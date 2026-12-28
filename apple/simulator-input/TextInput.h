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

static BOOL sendEdit(CFTypeRef client, NSString *text) {
  if (!text.length) {
    CFTypeRef (*key)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, Boolean, uint32_t) =
      dlsym(RTLD_DEFAULT, "IOHIDEventCreateKeyboardEvent");
    if (!key) return NO;
    CFTypeRef down = key(NULL, mach_absolute_time(), 7, 42, true, 0);
    CFTypeRef up = key(NULL, mach_absolute_time(), 7, 42, false, 0);
    BOOL ready = down && up && !inputStopped();
    if (ready) {
      dispatchEvent(client, down);
      dispatchEvent(client, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return ready;
  }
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
  if (!field) return refused;
  NSString *value = fieldValue(field);
  NSRange range = selectionOf(field);
  if (!value || range.location > value.length || range.length > value.length - range.location) return refused;
  BOOL secure = [fill[@"secure"] boolValue];
  if (secure && [text rangeOfCharacterFromSet:
      [[NSCharacterSet characterSetWithRange:NSMakeRange(32, 95)] invertedSet]].location != NSNotFound)
    return refused;
  Outcome complete = {.delivery = @"complete"};
  if (fill && (!secure || !text.length) && [value isEqual:text]) return complete;
  BOOL selected = NO;
  if (fill && !NSEqualRanges(range, NSMakeRange(0, value.length))) {
    SEL select = sel_registerName("setSelectedTextRange:");
    if (![field respondsToSelector:select] || inputStopped() || ![field isEqual:focusedField(pid, fill)]) return refused;
    range = NSMakeRange(0, value.length);
    ((void (*)(id, SEL, NSRange))objc_msgSend)(field, select, range);
    selected = YES;
    const double limit = nowMs() + 350;
    while (!NSEqualRanges(selectionOf(field), range) && nowMs() < limit && !inputStopped()) usleep(10000);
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
    id current = focusedField(pid, fill);
    if (![field isEqual:current] || ![value isEqual:fieldValue(current)] ||
        !NSEqualRanges(selectionOf(current), range) || !sendEdit(client, part)) break;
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
