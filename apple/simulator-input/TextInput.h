// One Unicode event per command. A changed focus or an unverified edit must never trigger a retry.
static id focusedField(int expectedPid) {
  int pid = 0;
  id app = frontApp(&pid);
  if (pid != expectedPid || pid <= 0) return nil;
  id field = ask(app, "firstResponder");
  if (elementPid(field) != expectedPid) return nil;
  SEL traits = sel_registerName("traits");
  SEL range = sel_registerName("selectedTextRange");
  if (![field respondsToSelector:traits] || ![field respondsToSelector:range]) return nil;
  // The simulator can replace an existing password on the first insertion.
  if (((uint64_t (*)(id, SEL))objc_msgSend)(field, traits) & 0x1000000) return nil;
  return field;
}

static NSRange selectionOf(id field) {
  return ((NSRange (*)(id, SEL))objc_msgSend)(field, sel_registerName("selectedTextRange"));
}

static Outcome typeText(NSDictionary *plan) {
  Outcome refused = {.delivery = @"none", .failure = fail(@"typing-unproven", @"a focused plain field in the foreground app is required")};
  NSString *text = plan[@"text"];
  if (![text isKindOfClass:NSString.class] || !text.length || text.length > 1024 ||
      ![plan[@"expectedPid"] isKindOfClass:NSNumber.class]) return refused;
  const int pid = [plan[@"expectedPid"] intValue];
  id field = focusedField(pid);
  if (!field) return refused;
  NSString *original = ask(field, "value");
  NSString *value = original;
  NSRange range = selectionOf(field);
  if (![value isKindOfClass:NSString.class] || range.location > value.length || range.length > value.length - range.location) return refused;
  // AX can return the placeholder as the value of an empty field.
  id ui = ask(field, "uiElement");
  SEL raw = sel_registerName("axElement");
  if (![ui respondsToSelector:raw]) return refused;
  CFTypeRef ref = ((CFTypeRef (*)(id, SEL))objc_msgSend)(ui, raw);
  CFTypeRef placeholder = NULL;
  if (ref && copyAttribute(ref, 5043, &placeholder) == 0 && placeholder &&
      [value isEqual:(__bridge id)placeholder] && NSEqualRanges(range, NSMakeRange(0, 0))) value = @"";
  if (placeholder) CFRelease(placeholder);
  NSString *expected = [value stringByReplacingCharactersInRange:range withString:text];
  if ([expected isEqual:value]) return refused;
  CFTypeRef (*unicodeEvent)(CFAllocatorRef, uint64_t, const uint8_t *, CFIndex, uint32_t, uint32_t) =
    dlsym(RTLD_DEFAULT, "IOHIDEventCreateUnicodeEvent");
  if (!unicodeEvent) return refused;
  NSData *bytes = [text dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
  CFTypeRef client = createClient(NULL);
  if (!client) return refused;
  CFTypeRef event = unicodeEvent(NULL, mach_absolute_time(), bytes.bytes, bytes.length, 1, 0);
  struct pollfd host = {.fd = STDIN_FILENO, .events = POLLIN};
  id current = focusedField(pid);
  if (!event || ![field isEqual:current] || ![original isEqual:ask(current, "value")] || !NSEqualRanges(selectionOf(current), range) ||
      atomic_load(&shared.stop) || poll(&host, 1, 0) != 0) {
    if (event) CFRelease(event);
    CFRelease(client);
    return refused;
  }
  dispatchEvent(client, event);
  CFRelease(event);
  const double deadline = nowMs() + 750;
  BOOL verified = NO;
  do {
    usleep(10000);
    current = focusedField(pid);
    if (![field isEqual:current]) break;
    verified = [expected isEqual:ask(current, "value")] &&
      NSEqualRanges(selectionOf(current), NSMakeRange(range.location + text.length, 0));
  } while (!verified && nowMs() < deadline && !atomic_load(&shared.stop));
  CFRelease(client);
  if (verified) return (Outcome){.delivery = @"complete"};
  return (Outcome){.delivery = @"unconfirmed", .failure = fail(@"edit-unconfirmed", @"the field did not confirm the requested edit; it may have acted")};
}
