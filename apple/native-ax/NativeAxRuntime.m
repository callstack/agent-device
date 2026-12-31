#import "NativeAxRuntime.h"
#import "NativeAxClient.h"
#import "WebEditorHit.h"

// Clang exempts a main file from this check, and an imported one loses the exemption.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wnullability-completeness"
#import "SnapshotBridgeRuntime.m"
#pragma clang diagnostic pop

@protocol NativeAxHitElement <AgentDeviceForegroundElement>
+ (nullable id<NativeAxHitElement>)elementAtCoordinate:(CGPoint)point withVisualPadding:(BOOL)padding;
- (nullable void *)elementRef;
@end

// AXElement uses panel coordinates even when the app publishes a landscape tree.
static NSString *hitRotation(id<AgentDeviceDisplay> display) {
  [display update];
  return [display currentOrientation];
}

// Without a known orientation the panel point is unknown, so there is no transform.
static BOOL panelTransform(id<AgentDeviceDisplay> display, NSString *turn, CGAffineTransform *transform) {
  *transform = CGAffineTransformIdentity;
  if ([turn isEqual:@"rot0"]) return YES;
  CGFloat scale = [display pointScale];
  if (!(scale > 0)) return NO;
  CGSize size = [display nativeSize];
  if ([turn isEqual:@"rot90"]) *transform = CGAffineTransformMake(0, -1, 1, 0, 0, size.height / scale);
  else if ([turn isEqual:@"rot270"]) *transform = CGAffineTransformMake(0, 1, -1, 0, size.width / scale, 0);
  else return NO;
  return YES;
}

static BOOL samePanelFrame(CGRect expected, CGRect actual) {
  return fabs(CGRectGetMinX(expected) - CGRectGetMinX(actual)) <= 0.5 &&
         fabs(CGRectGetMinY(expected) - CGRectGetMinY(actual)) <= 0.5 &&
         fabs(CGRectGetMaxX(expected) - CGRectGetMaxX(actual)) <= 0.5 &&
         fabs(CGRectGetMaxY(expected) - CGRectGetMaxY(actual)) <= 0.5;
}

@implementation BridgeRuntime (NativeAxHitTest)

// A scrolled WebKit root can move above its host. Check one visible label against
// the exact AX reference and screen frame before publishing those coordinates.
- (BOOL)verifyScrolledPage:(NSDictionary *)remote host:(CGRect)host pid:(pid_t)pid
{
  // Only the single wrapper whose origin we used can supply the screen-coordinate proof.
  NSArray *pages = remote[kSnapshotChildren];
  if (pages.count != 1) return NO;
  NSDictionary *page = pages.firstObject;
  NSArray *wrappers = page[kSnapshotChildren];
  if (wrappers.count != 1 || ![page[kSnapshotAttributes][@5003] isEqual:@"WKAccessibilityWebPageObject"]) return NO;
  NSDictionary *wrapper = wrappers.firstObject;
  if (![wrapper[kSnapshotAttributes][@5003] isEqual:@"WebAccessibilityObjectWrapper"]) return NO;
  NSMutableArray *stack = [NSMutableArray arrayWithObject:wrapper];
  Class<NativeAxHitElement> cls = (Class<NativeAxHitElement>)objc_lookUpClass("AXElement");
  if (![cls respondsToSelector:@selector(elementAtCoordinate:withVisualPadding:)]) return NO;
  id<AgentDeviceDisplay> display = [(Class<AgentDeviceDisplay>)NSClassFromString(@"CADisplay") mainDisplay];
  NSString *turn = hitRotation(display);
  CGAffineTransform transform;
  if (!panelTransform(display, turn, &transform)) return NO;
  unsigned probes = 0;
  while (stack.count) {
    NSDictionary *node = stack.lastObject;
    [stack removeLastObject];
    [stack addObjectsFromArray:node[kSnapshotChildren]];
    NSDictionary *attributes = node[kSnapshotAttributes];
    if (![attributes[@2001] isKindOfClass:NSString.class] || ![attributes[@2001] length]) continue;
    id raw = attributes[@2003];
    CGRect box = CGRectZero;
    if (!raw || _valueGetType((__bridge const void *)raw) != 3 ||
        !_valueGetValue((__bridge const void *)raw, 3, &box) || CGRectIsEmpty(box)) continue;
    CGPoint point = CGPointMake(CGRectGetMidX(box), CGRectGetMidY(box));
    if (!CGRectContainsPoint(host, point)) continue;
    if (++probes > 4) return NO;
    id<NativeAxHitElement> hit = [cls elementAtCoordinate:CGPointApplyAffineTransform(point, transform) withVisualPadding:NO];
    // Skip covered labels, but a conflicting frame on the same element invalidates the page.
    if ([hit pid] != pid || ![SnapshotNodeElement(node) isEqual:(__bridge id)[hit elementRef]]) continue;
    return samePanelFrame(CGRectApplyAffineTransform(box, transform), [hit frame]) &&
        [turn isEqual:hitRotation(display)];
  }
  return NO;
}

- (nullable NSDictionary *)factsOfElement:(id)element error:(NSError **)error
{
  NSArray<NSString *> *names = @[
    kAttributeElementType, kAttributeElementBaseType, kAttributeLabel, kAttributeValue, kAttributeIdentifier,
    kAttributeFrame, kAttributeAutomationType, kAttributeTraits,
  ];
  NSArray<NSNumber *> *numbers = _attributeNumbersForNames(names);
  if (numbers.count != names.count) return nil;
  NSMutableDictionary *options = [_defaultSnapshotParameters() mutableCopy];
  options[@"attributes"] = numbers;
  options[@"maxDepth"] = @0;
  options[@"maxChildren"] = @0;
  options[@"maxArrayCount"] = @0;
  NSDictionary *snapshot = [_framework userTestingSnapshotForElement:element options:options error:error];
  if (![snapshot isKindOfClass:NSDictionary.class]) return nil;
  return [self nodeFromSnapshot:snapshot
                  namesByNumber:[NSDictionary dictionaryWithObjects:names forKeys:numbers]
             interactionOptions:nil
                       elements:nil];
}

- (NSDictionary *)readHitForProcess:(pid_t)pid point:(CGPoint)point requestId:(NSString *)requestId
{
  Class<NativeAxHitElement> elementClass = (Class<NativeAxHitElement>)objc_lookUpClass("AXElement");
  if (![elementClass respondsToSelector:@selector(elementAtCoordinate:withVisualPadding:)]) {
    return failureResponse(requestId, @"unsupported", @"hit-test-unavailable", @"AXRuntime has no coordinate hit test");
  }
  [self assertAutomationMode:YES];
  NSError *ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES secondaryPanel:nil];
  if (ownerFailure) {
    return captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
  }
  id<AgentDeviceDisplay> display = [(Class<AgentDeviceDisplay>)NSClassFromString(@"CADisplay") mainDisplay];
  NSString *rotation = hitRotation(display);
  NSDictionary *landscape = nil;
  CGAffineTransform transform;
  if (!panelTransform(display, rotation, &transform))
    return failureResponse(requestId, @"unsupported", @"hit-test-unavailable", @"unknown panel orientation or scale");
  if (!CGAffineTransformIsIdentity(transform)) {
    point = CGPointApplyAffineTransform(point, transform);
    CGSize size = [display nativeSize];
    CGFloat scale = [display pointScale];
    landscape = @{@"rotation":rotation, @"width":@(size.height / scale), @"height":@(size.width / scale),
                  @"x":@(point.x), @"y":@(point.y)};
  }
  id<NativeAxHitElement> element = [elementClass elementAtCoordinate:point withVisualPadding:NO];
  if (element && element.pid != pid) element = webEditorHit((id)element, element.pid);
  id reference = [element respondsToSelector:@selector(elementRef)] ? (__bridge id)[element elementRef] : nil;
  id hit = NSNull.null;
  if (reference) {
    NSError *readFailure = nil;
    NSDictionary *node = [self factsOfElement:reference error:&readFailure];
    if (!node) {
      return failureResponse(requestId, @"reader_unavailable", @"hit-element-unreadable",
          readFailure.localizedDescription ?: @"the hit element reported no facts");
    }
    if (landscape) {
      hit = @{@"pid":@([element pid]), @"node":node, @"landscape":landscape};
    } else hit = @{@"pid":@([element pid]), @"node":node};
  }
  ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES secondaryPanel:nil];
  if (ownerFailure) {
    return captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
  }
  if (![rotation isEqual:hitRotation(display)]) {
    return failureResponse(requestId, @"unsupported", @"hit-test-unavailable", @"display rotated during hit test");
  }
  return @{
    kProtocolVersionKey : @(kProtocolVersion),
    kSourceVersionKey : kSourceVersion,
    kRequestIdKey : requestId,
    @"ok" : @YES,
    @"hit" : hit,
  };
}

- (NSDictionary *)hitTestForProcess:(pid_t)pid
                              point:(CGPoint)point
                      maxDurationMs:(NSUInteger)maxDurationMs
                          requestId:(NSString *)requestId
                         generation:(NSString *)generation
{
  SnapshotWatchdogState *state = [SnapshotWatchdogState new];
  dispatch_source_t watchdog = startRequestWatchdog(maxDurationMs, state);
  NSDictionary *response = nil;
  @try {
    response = [self readHitForProcess:pid point:point requestId:requestId];
  } @catch (NSException *exception) {
    response = failureResponse(requestId, @"reader_unavailable", @"private-api-exception",
        exception.reason ?: @"hit test raised an exception");
  } @finally {
    state.completed = YES;
    dispatch_source_cancel(watchdog);
  }
  NSMutableDictionary *identified = [response mutableCopy];
  identified[@"pid"] = @(pid);
  identified[@"generation"] = generation;
  return identified;
}
@end
