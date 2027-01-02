// UIKit publishes the alert container as a window descendant. Never infer an alert
// from button text in ordinary app content or from the SpringBoard app switcher.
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

typedef struct {
  long children, traits, label;
} DialogAttributes;

// AXElement getters flatten a failed read into an empty value. Only AX's explicit
// attribute-unsupported and no-value answers can stand for a missing attribute.
static id dialogAttribute(id item, long attribute, Class type, id absent) {
  id ui = ask(item, "uiElement");
  SEL raw = sel_registerName("axElement");
  if (!copyAttribute || ![ui respondsToSelector:raw]) return nil;
  CFTypeRef ref = ((CFTypeRef (*)(id, SEL))objc_msgSend)(ui, raw);
  if (!ref) return nil;
  CFTypeRef result = NULL;
  int status = copyAttribute(ref, attribute, &result);
  id value = CFBridgingRelease(result);
  if ((status == -25205 || status == -25212) && !value) return absent;
  return status == 0 && [value isKindOfClass:type] ? value : nil;
}

static NSArray *dialogChildren(id item, DialogAttributes attributes) {
  NSArray *refs = dialogAttribute(item, attributes.children, NSArray.class, @[]);
  if (!refs || refs.count > 160) return nil;
  Class cls = NSClassFromString(@"AXElement");
  SEL wrap = sel_registerName("elementWithAXUIElement:");
  if (![cls respondsToSelector:wrap]) return nil;
  NSMutableArray *children = [NSMutableArray arrayWithCapacity:refs.count];
  for (id ref in refs) {
    id child = ((id (*)(id, SEL, CFTypeRef))objc_msgSend)(cls, wrap, (__bridge CFTypeRef)ref);
    if (!child) return nil;
    [children addObject:child];
  }
  return children;
}

static id readDialogTree(NSString *bundle, CGSize screen, NSMutableArray *targets, DialogAttributes attributes) {
  id display = ask(NSClassFromString(@"CADisplay"), "mainDisplay");
  NSString *turn = displayRotation(display);
  if (![@[@"rot0", @"rot90", @"rot270"] containsObject:turn ?: @""]) return nil;
  int pid = 0;
  id app = frontApp(&pid);
  NSString *owner = ask(app, "bundleId");
  BOOL system = [owner isEqual:@"com.apple.springboard"];
  if (pid <= 0 || ![bundle isKindOfClass:NSString.class] || !bundle.length || (!system && ![owner isEqual:bundle])) return nil;
  NSArray *level = dialogChildren(app, attributes);
  if (!level.count) return nil;
  id dialog = nil;
  for (int depth = 1; depth <= 5 && level.count; depth++) {
    NSMutableArray *next = [NSMutableArray array];
    if (level.count > 128) return nil;
    for (id item in level) {
      // Action sheets lack the alert trait. Only follow the two extra levels
      // when UIKit presents the controller inside an app-owned popover.
      if (elementPid(item) != pid) return nil;
      NSString *view = !system && depth >= 3 ? dialogAttribute(item, 5003, NSString.class, @"") : @"";
      NSNumber *traits = depth <= 3 ? dialogAttribute(item, attributes.traits, NSNumber.class, @0) : @0;
      if (!view || !traits) return nil;
      if ((traits.unsignedLongLongValue & (1ULL << 56)) ||
          [view isEqual:@"_UIAlertControllerPhoneTVMacView"]) {
        if (dialog) return nil;
        dialog = item;
      } else if (depth < 3 || (depth == 3 && [view isEqual:@"_UIPopoverView"]) ||
                 (depth == 4 && [view isEqual:@"UIView"])) {
        NSArray *children = dialogChildren(item, attributes);
        if (!children) return nil;
        [next addObjectsFromArray:children];
      }
    }
    level = next;
  }
  if (!dialog) {
    int current = 0;
    id foreground = frontApp(&current);
    if (system || current != pid || ![bundle isEqual:ask(foreground, "bundleId")] ||
        ![turn isEqual:displayRotation(display)]) return nil;
    return NSNull.null;
  }
  NSString *title = dialogAttribute(dialog, attributes.label, NSString.class, nil);
  if (![title isKindOfClass:NSString.class] || !title.length || (system && !namesSessionApp(title, bundle))) return nil;
  NSMutableArray *texts = [NSMutableArray array], *buttons = [NSMutableArray array];
  NSMutableArray *stack = [NSMutableArray arrayWithObject:dialog];
  unsigned visited = 0;
  while (stack.count) {
    if (++visited > 160) return nil;
    id item = stack.lastObject;
    [stack removeLastObject];
    if (elementPid(item) != pid) return nil;
    NSNumber *word = dialogAttribute(item, attributes.traits, NSNumber.class, @0);
    if (!word) return nil;
    const uint64_t traits = word.unsignedLongLongValue;
    NSString *label = (traits & (1 | 64)) ? dialogAttribute(item, attributes.label, NSString.class, @"") : @"";
    if (!label) return nil;
    if (traits & 1) {
      if (traits & 256) continue; // UIAccessibilityTraitNotEnabled
      if (!label.length || ![item respondsToSelector:@selector(frame)]) return nil;
      CGRect frame = ((CGRect (*)(id, SEL))objc_msgSend)(item, @selector(frame));
      CGPoint center = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
      if (CGRectIsEmpty(frame) || !CGRectContainsPoint((CGRect){CGPointZero,screen}, center)) return nil;
      [buttons addObject:@{@"label":label, @"x":@(center.x), @"y":@(center.y)}];
      [targets addObject:item];
    } else {
      if ((traits & 64) && label.length && ![label isEqual:title]) [texts addObject:label];
      NSArray *children = dialogChildren(item, attributes);
      if (!children) return nil;
      for (id child in children.reverseObjectEnumerator) [stack addObject:child];
    }
  }
  if (!buttons.count || ![turn isEqual:displayRotation(display)]) return nil;
  // AXElement frames and the live button hit are both in panel coordinates.
  return @{@"rotation":turn,@"pid":@(pid),@"system":@(system),@"title":title,@"message":[texts componentsJoinedByString:@"\n"],@"buttons":buttons};
}

static id readDialog(NSString *bundle, CGSize screen, NSMutableArray *targets) {
  NSNumber *(*number)(NSString *) = dlsym(RTLD_DEFAULT, "AXAttributeForXCAttribute");
  if (!number) return nil;
  DialogAttributes attributes = {
    .children = number(@"kAXXCAttributeChildren").longValue,
    .traits = number(@"kAXXCAttributeTraits").longValue,
    .label = number(@"kAXXCAttributeLabel").longValue,
  };
  if (attributes.children <= 0 || attributes.traits <= 0 || attributes.label <= 0) return nil;
  return readDialogTree(bundle, screen, targets, attributes);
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
