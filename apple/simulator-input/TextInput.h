#import "../native-ax/WebEditorHit.h"

static id receiverAtPoint(CGPoint point) {
  Class cls = NSClassFromString(@"AXElement");
  SEL hit = sel_registerName("elementAtCoordinate:withVisualPadding:");
  return [cls respondsToSelector:hit] ? ((id (*)(id, SEL, CGPoint, BOOL))objc_msgSend)(cls, hit, point, NO) : nil;
}

static id receiverInViewport(NSDictionary *point) {
  if (![point isKindOfClass:NSDictionary.class] || ![point[@"x"] isKindOfClass:NSNumber.class] ||
      ![point[@"y"] isKindOfClass:NSNumber.class]) return nil;
  id display = ask(NSClassFromString(@"CADisplay"), "mainDisplay");
  NSString *turn = displayRotation(display);
  CGSize screen;
  if (!screenSize(&screen) || ![@[@"rot0", @"rot90", @"rot270"] containsObject:turn ?: @""]) return nil;
  CGSize bounds = [turn isEqual:@"rot0"] ? screen : CGSizeMake(screen.height, screen.width);
  double x = [point[@"x"] doubleValue], y = [point[@"y"] doubleValue];
  if (![point[@"width"] isEqual:@(bounds.width)] || ![point[@"height"] isEqual:@(bounds.height)] ||
      !(x >= 0 && y >= 0 && x < bounds.width && y < bounds.height)) return nil;
  Position panel = panelPosition(x, y, screen, turn);
  id element = receiverAtPoint(CGPointMake(panel.x, panel.y));
  return [turn isEqual:displayRotation(display)] ? element : nil;
}

static BOOL validField(NSDictionary *field) {
  if (![field isKindOfClass:NSDictionary.class] || ![field[@"secure"] isKindOfClass:NSNumber.class]) return NO;
  if (field[@"multiline"] && (![field[@"multiline"] isEqual:@YES] || [field[@"secure"] boolValue])) return NO;
  if (!field[@"webPid"]) return [field[@"identifier"] isKindOfClass:NSString.class] && [field[@"identifier"] length];
  NSDictionary *point = field[@"point"];
  return [field[@"webPid"] isKindOfClass:NSNumber.class] && [field[@"webPid"] intValue] > 0 &&
    [field[@"label"] isKindOfClass:NSString.class] && [field[@"label"] length] &&
    [point isKindOfClass:NSDictionary.class] && [point[@"x"] isKindOfClass:NSNumber.class] && [point[@"y"] isKindOfClass:NSNumber.class];
}

// Each event requires confirmation. Focus loss or a missing confirmation never permits another event.
static id readFocusedField(int expectedPid, NSDictionary *identity, BOOL verifyHit) {
  int pid = 0;
  id app = frontApp(&pid);
  if (pid != expectedPid || pid <= 0) return nil;
  id field = ask(app, "firstResponder");
  const int webPid = [identity[@"webPid"] intValue];
  if (elementPid(field) != (webPid ?: expectedPid)) return nil;
  SEL traits = sel_registerName("traits");
  if (![field respondsToSelector:traits] || ![field respondsToSelector:sel_registerName("selectedTextRange")]) return nil;
  const uint64_t word = ((uint64_t (*)(id, SEL))objc_msgSend)(field, traits);
  BOOL secure = (word & 0x1000000) != 0;
  // A secure field can discard the previous password on the first insertion. Never append.
  if (secure != [identity[@"secure"] boolValue]) return nil;
  if (identity && ((word & (1ULL << 47)) != 0) != [identity[@"multiline"] boolValue]) return nil;
  if (identity[@"multiline"] && (!(word & (1ULL << 18)) || !(word & (1ULL << 21)))) return nil;
  if (webPid) {
    // WebKit exposes no AX identifier. The app's first responder must be the same
    // remote editing element as the live hit, even after the keyboard appears.
    NSDictionary *point = identity[@"point"];
    if (webPid == pid || !(word & (1ULL << 18)) || !(word & (1ULL << 21)) ||
        ![identity[@"label"] isEqual:ask(field, "label")]) return nil;
    if (verifyHit) {
      id hit = receiverInViewport(point);
      if (![field isEqual:webEditorHit(hit, webPid)]) return nil;
    }
  } else if (identity && ![identity[@"identifier"] isEqual:ask(field, "axIdentifier")]) return nil;
  return field;
}

static id focusedField(int pid, NSDictionary *identity) {
  return readFocusedField(pid, identity, YES);
}

static BOOL stillFocused(id field, int pid, NSDictionary *identity) {
  const double start = nowMs();
  return [field isEqual:focusedField(pid, identity)] && nowMs() - start <= kFrontReadLimitMs;
}

static NSRange selectionOf(id field) {
  return ((NSRange (*)(id, SEL))objc_msgSend)(field, sel_registerName("selectedTextRange"));
}

static BOOL inputStoppedWithin(int timeoutMs) {
  struct pollfd host = {.fd = STDIN_FILENO, .events = POLLIN};
  return atomic_load(&shared.stop) || poll(&host, 1, timeoutMs) != 0;
}

static BOOL inputStopped(void) { return inputStoppedWithin(0); }

// The rule of the runner's isPlaceholderValue: an empty field can also report a generic label.
static BOOL showsPlaceholder(NSString *value, id placeholder) {
  NSCharacterSet *blank = NSCharacterSet.whitespaceAndNewlineCharacterSet;
  NSString *shown = [value stringByTrimmingCharactersInSet:blank];
  if (!shown.length) return NO;
  return [shown isEqual:@"Text input field"] ||
    ([placeholder isKindOfClass:NSString.class] && [shown isEqual:[placeholder stringByTrimmingCharactersInSet:blank]]);
}

static NSString *fieldValue(id field, NSDictionary *identity) {
  NSString *value = ask(field, "value");
  if (value && ![value isKindOfClass:NSString.class]) return nil;
  if (value && !value.length) return @"";
  // AX can return the placeholder as the value of an empty field.
  id ui = ask(field, "uiElement");
  SEL raw = sel_registerName("axElement");
  if (![ui respondsToSelector:raw]) return nil;
  CFTypeRef ref = ((CFTypeRef (*)(id, SEL))objc_msgSend)(ui, raw);
  if (!value) {
    // An empty UIKit text view reports kAXErrorNoValue for its value attribute.
    if (!ref || !identity[@"multiline"] || identity[@"webPid"] ||
        !NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) return nil;
    CFTypeRef name = NULL, content = NULL;
    BOOL empty = copyAttribute(ref, 5003, &name) == 0 && [(__bridge id)name isEqual:@"UITextView"] &&
        copyAttribute(ref, 2006, &content) == -25212 && !content;
    if (name) CFRelease(name);
    if (content) CFRelease(content);
    return empty ? @"" : nil;
  }
  CFTypeRef placeholder = NULL;
  if (ref) copyAttribute(ref, 5043, &placeholder);
  if (showsPlaceholder(value, (__bridge id)placeholder) && NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) value = @"";
  if (placeholder) CFRelease(placeholder);
  return value;
}

static BOOL sendKey(CFTypeRef client, uint32_t page, uint32_t usage) {
  RunnerCreateKeyboardEvent key = hid.createKeyboardEvent;
  if (!key) return NO;
  CFTypeRef down = key(kCFAllocatorDefault, mach_absolute_time(), page, usage, true, 0);
  CFTypeRef up = key(kCFAllocatorDefault, mach_absolute_time(), page, usage, false, 0);
  BOOL ready = down && up && !inputStopped();
  if (ready) {
    hid.dispatchEvent(client, down);
    hid.dispatchEvent(client, up);
  }
  if (down) CFRelease(down);
  if (up) CFRelease(up);
  return ready;
}

static BOOL liveKeyboardKey(NSDictionary *point, int pid) {
  id element = receiverInViewport(point);
  SEL key = sel_registerName("isKeyboardKey");
  return elementPid(element) == pid && [element respondsToSelector:key] && ((BOOL (*)(id, SEL))objc_msgSend)(element, key);
}

static Outcome sendFieldKey(NSDictionary *plan) {
  // USB HID keyboard page (0x07). Never treat an unknown plan as Return.
  NSDictionary *codes = @{@"return":@40, @"escape":@41, @"delete":@42, @"tab":@43, @"space":@44,
                          @"home":@74, @"page-up":@75, @"forward-delete":@76, @"end":@77,
                          @"page-down":@78, @"right":@79, @"left":@80, @"down":@81, @"up":@82};
  NSDictionary *point = plan[@"dismissKey"];
  NSString *key = plan[@"key"];
  Outcome refused = {.delivery = @"none", .failure = fail(@"keyboard_press_unavailable", @"A keyboard press requires the same focused app field")};
  if (point) refused.failure = fail(@"keyboard_dismiss_unavailable", @"Dismiss requires a visible keyboard and the same focused field");
  if (point ? key != nil : (![key isKindOfClass:NSString.class] || !codes[key])) return refused;
  if ([key isEqual:@"return"]) refused.failure = fail(@"keyboard_return_unavailable", @"Return requires the same focused app field");
  NSDictionary *field = plan[@"field"];
  if (!validField(field) || ![plan[@"expectedPid"] isKindOfClass:NSNumber.class]) return refused;
  const int pid = [plan[@"expectedPid"] intValue];
  id focused = focusedField(pid, field);
  if (!focused) return refused;
  CFTypeRef client = hid.createClient(kCFAllocatorDefault);
  if (!client) return refused;
  // Consumer Eject toggles the software keyboard. Never send it without a fresh key hit.
  const double start = nowMs();
  BOOL sent = (!point || liveKeyboardKey(point, pid)) && stillFocused(focused, pid, field) &&
      nowMs() - start <= kFrontReadLimitMs && (point ? sendKey(client, 12, 184) : sendKey(client, 7, [codes[key] unsignedIntValue]));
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
  if (ready) hid.dispatchEvent(client, event);
  CFRelease(event);
  return ready;
}

static id fieldForEdit(int pid, NSDictionary *identity, BOOL fill) {
  id field = focusedField(pid, identity);
  // A delivered tap can precede UIKit's change of first responder. Wait only
  // for the named field in this app, before any text has been sent.
  if (!field && fill) {
    const double limit = nowMs() + 350;
    while (!field && nowMs() < limit && !inputStopped()) {
      int front = 0;
      frontApp(&front);
      if (front != pid) return nil;
      usleep(10000);
      field = focusedField(pid, identity);
    }
  }
  return field;
}

static BOOL selectForReplacement(id field, int pid, NSDictionary *identity, NSRange range) {
  SEL select = sel_registerName("setSelectedTextRange:");
  if (![field respondsToSelector:select] || inputStopped() || !stillFocused(field, pid, identity)) return NO;
  ((void (*)(id, SEL, NSRange))objc_msgSend)(field, select, range);
  const double limit = nowMs() + 350;
  while (!NSEqualRanges(selectionOf(field), range) && nowMs() < limit && !inputStopped()) usleep(10000);
  // Even an unconfirmed selection can change the field. The caller must report possible dispatch.
  return YES;
}

static BOOL confirmEdit(id field, int pid, NSDictionary *identity, NSString *expected, NSRange range) {
  const double deadline = nowMs() + 750;
  do {
    usleep(10000);
    // Editing can reflow the text under the old point. Confirm on the same
    // first responder. Each subsequent dispatch still requires a fresh hit.
    id current = readFocusedField(pid, identity, ![identity[@"multiline"] boolValue]);
    if (![field isEqual:current]) return NO;
    if ([expected isEqual:fieldValue(current, identity)] && NSEqualRanges(selectionOf(current), range)) return YES;
  } while (nowMs() < deadline && !inputStopped());
  return NO;
}

static Outcome typeText(NSDictionary *plan) {
  Outcome refused = {.delivery = @"none", .failure = fail(@"typing-unproven", @"could not prove the focused field and selection")};
  Outcome uncertain = {.delivery = @"unconfirmed", .failure = fail(@"edit-unconfirmed", @"the field did not confirm the requested edit; it may have acted")};
  NSString *text = plan[@"text"];
  NSDictionary *fill = plan[@"fill"];
  if (![text isKindOfClass:NSString.class] || (!fill && !text.length) || text.length > 1024 ||
      ![plan[@"expectedPid"] isKindOfClass:NSNumber.class]) return refused;
  NSNumber *delay = plan[@"delayMs"];
  if (delay && (![delay isKindOfClass:NSNumber.class] || delay.doubleValue != delay.intValue ||
                delay.intValue < 0 || delay.intValue > 10000)) return refused;
  NSDictionary *identity = fill ?: plan[@"focus"];
  if ((fill && plan[@"focus"]) || (identity && !validField(identity)) ||
      (!fill && identity && ((!identity[@"webPid"] && !identity[@"multiline"]) || [identity[@"secure"] boolValue]))) return refused;
  const int pid = [plan[@"expectedPid"] intValue];
  if ([text containsString:@"\n"] && ![identity[@"multiline"] boolValue]) return refused;
  id field = fieldForEdit(pid, identity, fill != nil);
  if (!field) return refused;
  NSString *value = fieldValue(field, identity);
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
    return stillFocused(field, pid, identity) ? complete : refused;
  BOOL selected = NO;
  BOOL emptyWebLine = NO;
  if (fill && !NSEqualRanges(range, NSMakeRange(0, value.length))) {
    BOOL startedAtZero = NSEqualRanges(range, NSMakeRange(0, 0));
    range = NSMakeRange(0, value.length);
    if (!selectForReplacement(field, pid, identity, range)) return refused;
    selected = YES;
    // After Delete, an empty contenteditable can expose a non-selectable LF.
    // A real newline selects normally. Never infer clear success from this.
    if (startedAtZero && identity[@"webPid"] && identity[@"multiline"] && text.length && [value isEqual:@"\n"] &&
        NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) {
      emptyWebLine = YES;
      range = NSMakeRange(0, 0);
    }
    if (ambiguous && NSEqualRanges(selectionOf(field), NSMakeRange(0, 0))) {
      if (!text.length) return uncertain;
      value = @"";
      range = NSMakeRange(0, 0);
    }
  }
  // Secure fields can drop a multi-character Unicode event. Confirm each character
  // before sending the next one. AX exposes only the mask and the insertion point.
  CFTypeRef client = hid.createClient(kCFAllocatorDefault);
  if (!client) return selected ? uncertain : refused;
  Outcome result = selected ? uncertain : refused;
  const int delayMs = delay.intValue;
  const BOOL split = (secure || delayMs) && text.length;
  NSUInteger offset = 0;
  do {
    if (offset && delayMs && inputStoppedWithin(delayMs)) break;
    NSString *part = text;
    if (split)
      part = [text substringWithRange:[text rangeOfComposedCharacterSequenceAtIndex:offset]];
    NSString *expected = emptyWebLine ? part : [value stringByReplacingCharactersInRange:range withString:secure && part.length ? @"•" : part];
    if (!fill && [expected isEqual:value]) break;
    // AX wrappers can cache the old value after a successful edit.
    id current = focusedField(pid, identity);
    if (![field isEqual:current] || ![value isEqual:fieldValue(current, identity)] || !NSEqualRanges(selectionOf(current), range) ||
        !stillFocused(field, pid, identity) || !sendEdit(client, part)) break;
    result = uncertain;
    range = NSMakeRange(range.location + part.length, 0);
    if (!confirmEdit(field, pid, identity, expected, range)) break;
    value = expected;
    emptyWebLine = NO;
    offset += part.length;
    if (offset == text.length) result = complete;
  } while (offset < text.length);
  CFRelease(client);
  return result;
}
