// Each event requires confirmation. Focus loss or a missing confirmation never permits another event.
static id focusedField(int expectedPid, NSDictionary *fill) {
  int pid = 0;
  id app = frontApp(&pid);
  if (pid != expectedPid || pid <= 0) return nil;
  id field = ask(app, "firstResponder");
  if (elementPid(field) != expectedPid) return nil;
  SEL traits = sel_registerName("traits");
  if (![field respondsToSelector:traits] || ![field respondsToSelector:sel_registerName("selectedTextRange")]) return nil;
  BOOL secure = (((uint64_t (*)(id, SEL))objc_msgSend)(field, traits) & 0x1000000) != 0;
  // A secure field can discard the previous password on the first insertion. Never append.
  if (secure != [fill[@"secure"] boolValue]) return nil;
  if (fill && ![fill[@"identifier"] isEqual:ask(field, "axIdentifier")]) return nil;
  return field;
}

static BOOL stillFocused(id field, int pid, NSDictionary *fill) {
  const double start = nowMs();
  return [field isEqual:focusedField(pid, fill)] && nowMs() - start <= kFrontReadLimitMs;
}

static NSRange selectionOf(id field) {
  return ((NSRange (*)(id, SEL))objc_msgSend)(field, sel_registerName("selectedTextRange"));
}

static BOOL inputStopped(void) {
  struct pollfd host = {.fd = STDIN_FILENO, .events = POLLIN};
  return atomic_load(&shared.stop) || poll(&host, 1, 0) != 0;
}

static NSString *fieldValue(id field) {
  NSString *value = ask(field, "value");
  if (![value isKindOfClass:NSString.class]) return nil;
  if (!value.length) return @"";
  // AX can return the placeholder as the value of an empty field.
  id ui = ask(field, "uiElement");
  SEL raw = sel_registerName("axElement");
  if (![ui respondsToSelector:raw]) return nil;
  CFTypeRef ref = ((CFTypeRef (*)(id, SEL))objc_msgSend)(ui, raw);
  CFTypeRef placeholder = NULL;
  if (ref && copyAttribute(ref, 5043, &placeholder) == 0 && placeholder &&
      [value isEqual:(__bridge id)placeholder] && NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) value = @"";
  if (placeholder) CFRelease(placeholder);
  return value;
}

static BOOL sendKey(CFTypeRef client, uint32_t page, uint32_t usage) {
  CFTypeRef (*key)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, Boolean, uint32_t) =
    dlsym(RTLD_DEFAULT, "IOHIDEventCreateKeyboardEvent");
  if (!key) return NO;
  CFTypeRef down = key(NULL, mach_absolute_time(), page, usage, true, 0);
  CFTypeRef up = key(NULL, mach_absolute_time(), page, usage, false, 0);
  BOOL ready = down && up && !inputStopped();
  if (ready) {
    dispatchEvent(client, down);
    dispatchEvent(client, up);
  }
  if (down) CFRelease(down);
  if (up) CFRelease(up);
  return ready;
}

static id receiverAtPoint(CGPoint point) {
  Class cls = NSClassFromString(@"AXElement");
  SEL hit = sel_registerName("elementAtCoordinate:withVisualPadding:");
  return [cls respondsToSelector:hit] ? ((id (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(cls, hit, point, NO) : nil;
}

static BOOL liveKeyboardKey(NSDictionary *point, int pid) {
  if (![point isKindOfClass:NSDictionary.class] || ![point[@"x"] isKindOfClass:NSNumber.class] ||
      ![point[@"y"] isKindOfClass:NSNumber.class]) return NO;
  id element = receiverAtPoint(CGPointMake([point[@"x"] doubleValue], [point[@"y"] doubleValue]));
  SEL key = sel_registerName("isKeyboardKey");
  return elementPid(element) == pid && [element respondsToSelector:key] && ((BOOL (*)(id, SEL))objc_msgSend)(element, key);
}

static Outcome sendFieldKey(NSDictionary *plan) {
  Outcome refused = {.delivery = @"none", .failure = fail(@"keyboard_return_unavailable", @"Return requires the same focused app field")};
  NSDictionary *point = plan[@"dismissKey"];
  if (point) refused.failure = fail(@"keyboard_dismiss_unavailable", @"Dismiss requires a visible keyboard and the same focused field");
  NSDictionary *field = plan[@"field"];
  if (![field isKindOfClass:NSDictionary.class] || ![field[@"identifier"] isKindOfClass:NSString.class] ||
      ![field[@"identifier"] length] || ![field[@"secure"] isKindOfClass:NSNumber.class] ||
      ![plan[@"expectedPid"] isKindOfClass:NSNumber.class]) return refused;
  const int pid = [plan[@"expectedPid"] intValue];
  id focused = focusedField(pid, field);
  if (!focused) return refused;
  CFTypeRef client = createClient(NULL);
  if (!client) return refused;
  // Consumer Eject toggles the software keyboard. Never send it without a fresh key hit.
  const double start = nowMs();
  BOOL sent = (!point || liveKeyboardKey(point, pid)) && stillFocused(focused, pid, field) &&
      nowMs() - start <= kFrontReadLimitMs && (point ? sendKey(client, 12, 184) : sendKey(client, 7, 40));
  if (sent) usleep(100000); // Allow the event client to flush both keys before release.
  CFRelease(client);
  // Return can navigate or dismiss the keyboard. Never repeat it based on the next screen.
  return sent ? (Outcome){.delivery = @"sent"} : refused;
}

static BOOL sendEdit(CFTypeRef client, NSString *text) {
  if (!text.length) return sendKey(client, 7, 42);
  CFTypeRef (*unicodeEvent)(CFAllocatorRef, uint64_t, const uint8_t *, CFIndex, uint32_t, uint32_t) =
    dlsym(RTLD_DEFAULT, "IOHIDEventCreateUnicodeEvent");
  if (!unicodeEvent) return NO;
  NSData *bytes = [text dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
  CFTypeRef event = unicodeEvent(NULL, mach_absolute_time(), bytes.bytes, bytes.length, 1, 0);
  if (!event) return NO;
  BOOL ready = !inputStopped();
  if (ready) dispatchEvent(client, event);
  CFRelease(event);
  return ready;
}

static Outcome typeText(NSDictionary *plan) {
  Outcome refused = {.delivery = @"none", .failure = fail(@"typing-unproven", @"could not prove the focused field and selection")};
  Outcome uncertain = {.delivery = @"unconfirmed", .failure = fail(@"edit-unconfirmed", @"the field did not confirm the requested edit; it may have acted")};
  NSString *text = plan[@"text"];
  NSDictionary *fill = plan[@"fill"];
  if (![text isKindOfClass:NSString.class] || (!fill && !text.length) || text.length > 1024 ||
      ![plan[@"expectedPid"] isKindOfClass:NSNumber.class]) return refused;
  if (fill && (![fill isKindOfClass:NSDictionary.class] || ![fill[@"identifier"] isKindOfClass:NSString.class] ||
      ![fill[@"identifier"] length] || ![fill[@"secure"] isKindOfClass:NSNumber.class])) return refused;
  const int pid = [plan[@"expectedPid"] intValue];
  id field = focusedField(pid, fill);
  // A delivered tap can precede UIKit's change of first responder. Wait only
  // for the named field in this app, before any text has been sent.
  if (!field && fill) {
    const double limit = nowMs() + 350;
    while (!field && nowMs() < limit && !inputStopped()) {
      int front = 0;
      frontApp(&front);
      if (front != pid) return refused;
      usleep(10000);
      field = focusedField(pid, fill);
    }
  }
  if (!field) return refused;
  NSString *value = fieldValue(field);
  NSRange range = selectionOf(field);
  if (!value || range.location > value.length || range.length > value.length - range.location) return refused;
  BOOL secure = [fill[@"secure"] boolValue];
  if (secure && [text rangeOfCharacterFromSet:
      [[NSCharacterSet characterSetWithRange:NSMakeRange(32, 95)] invertedSet]].location != NSNotFound)
    return refused;
  Outcome complete = {.delivery = @"complete"};
  // A real value can equal the placeholder with its caret at zero. Try to
  // select that value before treating it as empty. A placeholder has no range.
  NSString *raw = fill && !value.length ? ask(field, "value") : nil;
  BOOL ambiguous = [raw isKindOfClass:NSString.class] && raw.length;
  if (ambiguous) value = raw;
  if (fill && !ambiguous && (!secure || !text.length) && [value isEqual:text])
    return stillFocused(field, pid, fill) ? complete : refused;
  BOOL selected = NO;
  if (fill && !NSEqualRanges(range, NSMakeRange(0, value.length))) {
    SEL select = sel_registerName("setSelectedTextRange:");
    if (![field respondsToSelector:select] || inputStopped() || !stillFocused(field, pid, fill)) return refused;
    range = NSMakeRange(0, value.length);
    ((void (*)(id, SEL, NSRange))objc_msgSend)(field, select, range);
    selected = YES;
    const double limit = nowMs() + 350;
    while (!NSEqualRanges(selectionOf(field), range) && nowMs() < limit && !inputStopped()) usleep(10000);
    if (ambiguous && NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) {
      if (!text.length) return uncertain;
      value = @"";
      range = NSMakeRange(0, 0);
    }
  }
  // Secure fields can drop a multi-character Unicode event. Confirm each character
  // before sending the next one. AX exposes only the mask and the insertion point.
  CFTypeRef client = createClient(NULL);
  if (!client) return selected ? uncertain : refused;
  Outcome result = selected ? uncertain : refused;
  const NSUInteger count = secure && text.length ? text.length : 1;
  for (NSUInteger i = 0; i < count; i++) {
    NSString *part = secure && text.length ? [text substringWithRange:NSMakeRange(i, 1)] : text;
    NSString *expected = [value stringByReplacingCharactersInRange:range withString:secure && part.length ? @"•" : part];
    if (!fill && [expected isEqual:value]) break;
    // AX wrappers can cache the old value after a successful edit.
    id current = focusedField(pid, fill);
    if (![field isEqual:current] || ![value isEqual:fieldValue(current)] || !NSEqualRanges(selectionOf(current), range) ||
        !stillFocused(field, pid, fill) || !sendEdit(client, part)) break;
    result = uncertain;
    range = NSMakeRange(range.location + part.length, 0);
    const double deadline = nowMs() + 750;
    BOOL confirmed = NO;
    do {
      usleep(10000);
      current = focusedField(pid, fill);
      if (![field isEqual:current]) break;
      confirmed = [expected isEqual:fieldValue(current)] && NSEqualRanges(selectionOf(current), range);
    } while (!confirmed && nowMs() < deadline && !inputStopped());
    if (!confirmed) break;
    value = expected;
    if (i + 1 == count) result = complete;
  }
  CFRelease(client);
  return result;
}
