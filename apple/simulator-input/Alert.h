// UIKit publishes the alert container as a window descendant. Never infer an alert
// from button text in ordinary app content or from the SpringBoard app switcher.
static uint64_t alertTraits(id element) {
  SEL traits = sel_registerName("traits");
  return [element respondsToSelector:traits] ? ((uint64_t (*)(id, SEL))objc_msgSend)(element, traits) : 0;
}

static BOOL namesSessionApp(NSString *title, NSString *bundle) {
  id workspace = ask(NSClassFromString(@"LSApplicationWorkspace"), "defaultWorkspace");
  NSString *match = nil;
  for (id app in ask(workspace, "allInstalledApplications")) {
    NSString *name = ask(app, "localizedName");
    if (!name.length || ![title hasPrefix:[NSString stringWithFormat:@"“%@” ", name]]) continue;
    if (match || ![ask(app, "bundleIdentifier") isEqual:bundle]) return NO;
    match = name;
  }
  return match != nil;
}

static id readDialog(NSString *bundle, CGSize screen, NSMutableArray *targets) {
  int pid = 0;
  id app = frontApp(&pid);
  NSString *owner = ask(app, "bundleId");
  BOOL system = [owner isEqual:@"com.apple.springboard"];
  if (pid <= 0 || ![bundle isKindOfClass:NSString.class] || !bundle.length || (!system && ![owner isEqual:bundle])) return nil;
  NSArray *level = ask(app, "children");
  if (!level.count) return nil;
  id dialog = nil;
  for (int depth = 1; depth <= 3; depth++) {
    NSMutableArray *next = [NSMutableArray array];
    if (level.count > 128) return nil;
    for (id item in level) {
      if (alertTraits(item) & (1ULL << 56)) {
        if (dialog) return nil;
        dialog = item;
      } else if (depth < 3) {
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
  if (!buttons.count) return nil;
  return @{@"pid":@(pid),@"system":@(system),@"title":title,@"message":[texts componentsJoinedByString:@"\n"],@"buttons":buttons};
}

static BOOL matchesDialog(NSDictionary *plan, CGSize screen, Position point) {
  NSMutableArray *targets = [NSMutableArray array];
  NSDictionary *choice = plan[@"choice"];
  id current = readDialog(plan[@"alert"], screen, targets);
  if (![current isKindOfClass:NSDictionary.class] || ![current isEqual:choice[@"observation"]]) return NO;
  NSArray *buttons = current[@"buttons"];
  id match = nil;
  for (NSUInteger i = 0; i < buttons.count; i++) {
    NSDictionary *button = buttons[i];
    if (![button[@"label"] isEqual:choice[@"label"]]) continue;
    if (match || point.x != [button[@"x"] doubleValue] || point.y != [button[@"y"] doubleValue]) return NO;
    match = targets[i];
  }
  const double start = nowMs();
  return match && [match isEqual:receiverAtPoint(CGPointMake(point.x,point.y))] &&
      nowMs() - start <= kFrontReadLimitMs;
}
