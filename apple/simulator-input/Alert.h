// UIKit publishes the alert container as a window descendant. Never infer an alert
// from button text in ordinary app content or from the SpringBoard app switcher.
static uint64_t alertTraits(id element) {
  SEL traits = sel_registerName("traits");
  return [element respondsToSelector:traits] ? ((uint64_t (*)(id, SEL))objc_msgSend)(element, traits) : 0;
}

static NSString *permissionSubject(NSString *title) {
  BOOL request = [title hasPrefix:@"Allow “"];
  if (!request && ![title hasPrefix:@"“"]) return nil;
  NSUInteger start = request ? @"Allow “".length : 1;
  NSRange end = [title rangeOfString:@"”" options:0 range:NSMakeRange(start, title.length - start)];
  if (end.location == NSNotFound || end.location == start) return nil;
  NSString *rest = [title substringFromIndex:NSMaxRange(end)];
  if (![rest hasPrefix:request ? @" to " : @" "]) return nil;
  if ([title rangeOfString:@"“" options:0 range:NSMakeRange(start, title.length - start)].location != NSNotFound ||
      [rest containsString:@"”"]) return nil;
  return [title substringWithRange:NSMakeRange(start, end.location - start)];
}

static BOOL namesSessionApp(NSString *title, NSString *bundle) {
  NSString *subject = permissionSubject(title);
  if (!subject) return NO;
  id workspace = ask(NSClassFromString(@"LSApplicationWorkspace"), "defaultWorkspace");
  NSString *match = nil;
  for (id app in ask(workspace, "allInstalledApplications")) {
    NSString *name = ask(app, "localizedName");
    if (![subject isEqualToString:name]) continue;
    if (match || ![ask(app, "bundleIdentifier") isEqual:bundle]) return NO;
    match = name;
  }
  return match != nil;
}

static NSString *dialogViewClass(id item, int pid) {
  if (elementPid(item) != pid) return nil;
  id ui = ask(item, "uiElement");
  SEL raw = sel_registerName("axElement");
  if (![ui respondsToSelector:raw]) return nil;
  CFTypeRef ref = ((CFTypeRef (*)(id, SEL))objc_msgSend)(ui, raw);
  CFTypeRef name = NULL;
  int status = ref && copyAttribute ? copyAttribute(ref, 5003, &name) : -1;
  id value = CFBridgingRelease(name);
  return status == 0 && [value isKindOfClass:NSString.class] ? value : nil;
}

static id readDialog(NSString *bundle, CGSize screen, NSMutableArray *targets) {
  id display = ask(NSClassFromString(@"CADisplay"), "mainDisplay");
  NSString *turn = displayRotation(display);
  if (![@[@"rot0", @"rot90", @"rot270"] containsObject:turn ?: @""]) return nil;
  int pid = 0;
  id app = frontApp(&pid);
  NSString *owner = ask(app, "bundleId");
  BOOL system = [owner isEqual:@"com.apple.springboard"];
  if (pid <= 0 || ![bundle isKindOfClass:NSString.class] || !bundle.length || (!system && ![owner isEqual:bundle])) return nil;
  NSArray *level = ask(app, "children");
  if (!level.count) return nil;
  id dialog = nil;
  for (int depth = 1; depth <= 5 && level.count; depth++) {
    NSMutableArray *next = [NSMutableArray array];
    if (level.count > 128) return nil;
    for (id item in level) {
      // Action sheets lack the alert trait. Only follow the two extra levels
      // when UIKit presents the controller inside an app-owned popover.
      NSString *view = !system && depth >= 3 ? dialogViewClass(item, pid) : nil;
      if ((depth <= 3 && (alertTraits(item) & (1ULL << 56))) ||
          [view isEqual:@"_UIAlertControllerPhoneTVMacView"]) {
        if (dialog) return nil;
        dialog = item;
      } else if (depth < 3 || (depth == 3 && [view isEqual:@"_UIPopoverView"]) ||
                 (depth == 4 && [view isEqual:@"UIView"])) {
        NSArray *children = ask(item, "children");
        if (children) [next addObjectsFromArray:children];
      }
    }
    level = next;
  }
  if (!dialog) return system ? nil : NSNull.null;
  NSString *title = ask(dialog, "label");
  if (![title isKindOfClass:NSString.class] || !title.length || (system && !namesSessionApp(title, bundle))) return nil;
  NSMutableArray *texts = [NSMutableArray array], *buttons = [NSMutableArray array];
  NSMutableArray *stack = [NSMutableArray arrayWithObject:dialog];
  unsigned visited = 0;
  while (stack.count) {
    if (++visited > 160) return nil;
    id item = stack.lastObject;
    [stack removeLastObject];
    const uint64_t traits = alertTraits(item);
    NSString *label = ask(item, "label");
    if (traits & 1) {
      if (traits & 256) continue; // UIAccessibilityTraitNotEnabled
      if (elementPid(item) != pid || !label.length || ![item respondsToSelector:@selector(frame)]) return nil;
      CGRect frame = ((CGRect (*)(id, SEL))objc_msgSend)(item, @selector(frame));
      CGPoint center = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
      if (CGRectIsEmpty(frame) || !CGRectContainsPoint((CGRect){CGPointZero,screen}, center)) return nil;
      [buttons addObject:@{@"label":label, @"x":@(center.x), @"y":@(center.y)}];
      [targets addObject:item];
    } else {
      if ((traits & 64) && label.length && ![label isEqual:title]) [texts addObject:label];
      for (id child in [ask(item, "children") reverseObjectEnumerator]) [stack addObject:child];
    }
  }
  if (!buttons.count || ![turn isEqual:displayRotation(display)]) return nil;
  // AXElement frames and the live button hit are both in panel coordinates.
  return @{@"rotation":turn,@"pid":@(pid),@"system":@(system),@"title":title,@"message":[texts componentsJoinedByString:@"\n"],@"buttons":buttons};
}

static BOOL matchesDialog(NSDictionary *plan, CGSize screen, Position point) {
  NSMutableArray *targets = [NSMutableArray array];
  NSDictionary *choice = plan[@"choice"];
  id current = readDialog(plan[@"alert"], screen, targets);
  if (![current isKindOfClass:NSDictionary.class] || ![current isEqual:choice[@"observation"]] ||
      ![current[@"pid"] isEqual:plan[@"expectedPid"]]) return NO;
  NSArray *buttons = current[@"buttons"];
  id match = nil;
  for (NSUInteger i = 0; i < buttons.count; i++) {
    NSDictionary *button = buttons[i];
    if (![button[@"label"] isEqual:choice[@"label"]]) continue;
    if (match || point.x != [button[@"x"] doubleValue] || point.y != [button[@"y"] doubleValue]) return NO;
    match = targets[i];
  }
  return match && [match isEqual:receiverAtPoint(CGPointMake(point.x,point.y))];
}
