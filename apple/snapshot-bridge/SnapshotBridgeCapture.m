#import "SnapshotBridgeCapture.h"
#if AGENT_DEVICE_NATIVE_AX
#import "SnapshotBridgeRuntime.h"
#import "SnapshotBridgeSurfaceHosts.h"
#import <dlfcn.h>
#endif

NSErrorDomain const SnapshotCaptureErrorDomain = @"agent-device.snapshot";

NSString *const kSnapshotAttributes = @"UIAccessibilitySnapshotKeyAttributes";
NSString *const kSnapshotChildren = @"UIAccessibilitySnapshotKeyChildren";
static NSString *const kSnapshotElement = @"UIAccessibilitySnapshotKeyElement";
static NSString *const childCountKey = @"UIAccessibilitySnapshotKeyChildrenCount";
// One request reads at most this many levels, the window the former 64-level default used, so trees
// up to 65 levels keep their request sequence; deeper levels arrive through continuations. On deep
// trees the AX server rejects a request that would return more than about 62 levels (measured on
// iOS 26.5), so there the first request is rejected once and the halving ladder settles at 32,
// which the host then sends as a depth hint.
const NSUInteger kMaximumRequestLevels = 65;
// Sized for the daemon's default depth bound (128 levels). Each root-to-leaf path needs one
// continuation per accepted-depth window, so the budget scales with the depth it must cover.
const NSUInteger kMaximumRequestsPerCapture = 64;

id SnapshotNodeElement(NSDictionary *node)
{
  id element = node[kSnapshotElement];
  return element == [NSNull null] ? nil : element;
}

@interface SnapshotTreeCapture : NSObject
@property(nonatomic, copy) SnapshotElementReader reader;
@property(nonatomic) NSUInteger acceptedDepth;
@property(nonatomic) NSUInteger remainingNodes;
@property(nonatomic) NSUInteger maximumNodes;
@property(nonatomic) NSUInteger requests;
@property(nonatomic) NSUInteger rejected;
@property(nonatomic) BOOL truncated;
#if AGENT_DEVICE_NATIVE_AX
@property(nonatomic) BOOL readingRemote;
@property(nonatomic) BOOL hasShareScene;
#endif
- (nullable NSDictionary *)read:(id)element depth:(NSUInteger)depth error:(NSError **)error;
- (nullable NSDictionary *)materialize:(NSDictionary *)tree depth:(NSUInteger)depth nativeLevels:(NSUInteger)nativeLevels error:(NSError **)error;
@end

@implementation SnapshotTreeCapture
#if AGENT_DEVICE_NATIVE_AX
// AXRuntime's element class attribute. Only follow the actual leaf reference, never a parallel array.
static NSString *elementClass(NSDictionary *tree)
{
  return tree[kSnapshotAttributes][@5003];
}

- (NSDictionary *)remoteTree:(NSDictionary *)leaf sharing:(BOOL)sharing depth:(NSUInteger)depth error:(NSError **)error
{
  if (![elementClass(leaf) isEqual:@"AXRemoteElement"] || [leaf[kSnapshotChildren] count]) return leaf;
  id element = SnapshotNodeElement(leaf);
  int (*getPid)(const void *, pid_t *) = dlsym(RTLD_DEFAULT, "AXUIElementGetPid");
  pid_t pid = 0;
  if (!element || !getPid || getPid((__bridge const void *)element, &pid) || pid <= 0) return leaf;
  NSString *start = SnapshotBridgeProcessStartTime(pid);
  if (!start) return leaf;
  NSString *ownerKey = @"webContentPid";
  if (sharing) {
    if (isSimulatorSharingService(pid)) ownerKey = @"sharingPid";
    else if (self.hasShareScene && isSimulatorSaveToFiles(pid)) ownerKey = @"filesPid";
    else if (!self.hasShareScene && isSimulatorDocumentPicker(pid)) ownerKey = @"pickerPid";
    else return leaf;
  } else if (!isSimulatorWebContent(pid)) return leaf;
  NSError *failure = nil;
  NSDictionary *root = [self read:element depth:depth error:&failure];
  if (!root && [failure.userInfo[@"accessibility-error"] isEqual:@(-25215)]) {
    if (error) *error = [NSError errorWithDomain:@"agent-device.web-content" code:-25215 userInfo:nil];
    return nil;
  }
  if (![start isEqual:SnapshotBridgeProcessStartTime(pid)] ||
      ![elementClass(root) isEqual:@"AXRemoteElement"]) return leaf;
  NSArray *children = root[kSnapshotChildren];
  // A reused sharing service can retain an empty scene beside the live one.
  // Its host frame copies the active sheet, but the service reports CGRectZero.
  if (sharing && !children.count && [root[childCountKey] isEqual:@0]) {
    Boolean (*getValue)(const void *, uint32_t, void *) = dlsym(RTLD_DEFAULT, "AXValueGetValue");
    id raw = root[kSnapshotAttributes][@2003];
    CGRect rect;
    if (getValue && raw && getValue((__bridge const void *)raw, 3, &rect) && CGRectEqualToRect(rect, CGRectZero)) {
      NSMutableDictionary *empty = [leaf mutableCopy];
      empty[@"emptySharingPid"] = @(pid);
      return empty;
    }
  }
  // Editing adds a second window beside the scene. Drop only its empty gesture
  // container paired with a live scene of the same process below.
  if (sharing && children.count == 1 && [elementClass(children.firstObject) isEqual:@"UITrackingWindowView"]) {
    NSArray *views = children.firstObject[kSnapshotChildren];
    if (![children.firstObject[childCountKey] isEqual:@1] || views.count != 1 || ![elementClass(views.firstObject) isEqual:@"UIEditingOverlayGestureView"] ||
        ![views.firstObject[childCountKey] isEqual:@0] || [views.firstObject[kSnapshotChildren] count]) return leaf;
    NSMutableDictionary *empty = [leaf mutableCopy];
    empty[@"emptySharingPid"] = @(pid);
    return empty;
  }
  if ([ownerKey isEqual:@"pickerPid"] && children.count == 2 &&
      [elementClass(children.lastObject) isEqual:@"_UITouchFallbackView"] &&
      [children.lastObject[childCountKey] isEqual:@0] && ![children.lastObject[kSnapshotChildren] count]) {
    children = @[children.firstObject];
  }
  NSString *expectedRoot = sharing ? @"UITransitionView" : @"WKAccessibilityWebPageObject";
  if (children.count != 1 || ![elementClass(children.firstObject) isEqual:expectedRoot] ||
      ![children.firstObject[kSnapshotChildren] count]) return leaf;
  NSMutableDictionary *page = [leaf mutableCopy];
  page[kSnapshotChildren] = children;
  page[childCountKey] = @1;
  if ([ownerKey isEqual:@"sharingPid"]) self.hasShareScene = YES;
  page[ownerKey] = @(pid);
  return page;
}
#endif

- (nullable NSDictionary *)read:(id)element depth:(NSUInteger)depth error:(NSError **)error
{
  NSUInteger attemptDepth = MIN(depth, self.acceptedDepth);
  for (NSUInteger retries = 0;; retries++) {
    if (self.requests >= kMaximumRequestsPerCapture) {
      if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorBudgetExhausted
          userInfo:@{NSLocalizedDescriptionKey: @"snapshot continuation request budget exhausted"}];
      return nil;
    }
    self.requests++;
    NSError *failure = nil;
    id tree = self.reader(element, attemptDepth, MIN(self.maximumNodes, self.remainingNodes + 1), &failure);
    if (tree) return tree;
    NSNumber *nativeCode = failure.userInfo[@"accessibility-error"];
#if AGENT_DEVICE_NATIVE_AX
    if ([nativeCode isEqual:@(-25215)]) {
      if (error) *error = failure;
      return nil;
    }
#endif
    BOOL rejected = ([nativeCode isKindOfClass:NSNumber.class] && nativeCode.integerValue == -25201) ||
        ([failure.domain isEqualToString:@"com.apple.dt.xctest.automation-support.error"] && failure.code == 5);
    if (rejected) self.rejected++;
    if (!rejected || attemptDepth <= 1 || retries >= 2) {
      if (error) *error = failure;
      return nil;
    }
    attemptDepth = MAX(1, attemptDepth / 2);
    self.acceptedDepth = attemptDepth;
  }
}

- (nullable NSDictionary *)materialize:(NSDictionary *)tree depth:(NSUInteger)depth nativeLevels:(NSUInteger)nativeLevels error:(NSError **)error
{
  if (![tree isKindOfClass:NSDictionary.class] ||
      ![tree[kSnapshotAttributes] isKindOfClass:NSDictionary.class] ||
      ![tree[kSnapshotChildren] isKindOfClass:NSArray.class]) {
    if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorMalformedContinuation
        userInfo:@{NSLocalizedDescriptionKey: @"malformed snapshot continuation"}];
    return nil;
  }
  if (self.remainingNodes == 0) {
    self.truncated = YES;
    return nil;
  }
  self.remainingNodes--;
  NSArray *children = tree[kSnapshotChildren];
  NSNumber *childCount = tree[childCountKey];
  BOOL knownChildCount = [childCount isKindOfClass:NSNumber.class] && childCount.doubleValue >= 0 &&
      childCount.doubleValue == (double)childCount.unsignedIntegerValue;
  if (nativeLevels <= 1 && !knownChildCount && depth <= 1) self.truncated = YES;
  if (depth > 1 && nativeLevels <= 1 && !knownChildCount) {
    if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorBoundaryChildCountUnavailable
        userInfo:@{NSLocalizedDescriptionKey: @"snapshot boundary child count unavailable"}];
    return nil;
  }
  BOOL withheld = knownChildCount && childCount.unsignedIntegerValue > children.count;
  if (depth <= 1 || self.remainingNodes == 0) {
    self.truncated |= children.count > 0 || withheld;
    if (children.count == 0) return tree;
    NSMutableDictionary *bounded = [tree mutableCopy];
    bounded[kSnapshotChildren] = @[];
    return bounded;
  }
#if AGENT_DEVICE_NATIVE_AX
  if (self.readingRemote && (withheld || (!tree[@"webContentPid"] && !tree[@"sharingPid"] && !tree[@"filesPid"] && !tree[@"pickerPid"] && [elementClass(tree) isEqual:@"AXRemoteElement"]))) {
    if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorMalformedContinuation userInfo:nil];
    return nil;
  }
#endif
  if (withheld && children.count < self.remainingNodes) {
    id element = SnapshotNodeElement(tree);
    if (!element) {
      if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorContinuationElementUnavailable
          userInfo:@{NSLocalizedDescriptionKey: @"snapshot continuation element unavailable"}];
      return nil;
    }
    NSDictionary *continuation = [self read:element depth:depth error:error];
    if (!continuation) return nil;
    nativeLevels = MIN(depth, self.acceptedDepth);
    children = continuation[kSnapshotChildren];
    if (![children isKindOfClass:NSArray.class]) {
      if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorMalformedContinuation
          userInfo:@{NSLocalizedDescriptionKey: @"malformed snapshot continuation"}];
      return nil;
    }
    if (children.count < MIN(childCount.unsignedIntegerValue, self.remainingNodes)) {
      if (error) *error = [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorTreeChanged
          userInfo:@{NSLocalizedDescriptionKey: @"snapshot continuation children unavailable"}];
      return nil;
    }
  }
  if (withheld && children.count < childCount.unsignedIntegerValue) self.truncated = YES;
  NSMutableArray *materialized = nil;
  NSUInteger index = 0;
  for (NSDictionary *child in children) {
    if (self.remainingNodes == 0) {
      self.truncated = YES;
      if (!materialized) materialized = [[children subarrayWithRange:NSMakeRange(0, index)] mutableCopy];
      break;
    }
    NSDictionary *source = child;
    NSUInteger levels = nativeLevels > 0 ? nativeLevels - 1 : 0;
#if AGENT_DEVICE_NATIVE_AX
    BOOL sharing = [elementClass(tree) isEqual:@"_UIScenePresentationView"];
    if (!self.readingRemote && depth > 3 && self.remainingNodes > 2 && (sharing || [elementClass(tree) isEqual:@"WKContentView"])) {
      source = [self remoteTree:child sharing:sharing depth:depth - 1 error:error];
      if (!source) return nil;
      if (source != child) levels = MIN(depth - 1, self.acceptedDepth);
    }
    if (source != child && !source[@"emptySharingPid"]) self.readingRemote = YES;
#endif
    NSDictionary *node = [self materialize:source depth:depth - 1 nativeLevels:levels error:error];
#if AGENT_DEVICE_NATIVE_AX
    if (source != child) self.readingRemote = NO;
#endif
    if (!node) return nil;
    if (node != child && !materialized) materialized = [[children subarrayWithRange:NSMakeRange(0, index)] mutableCopy];
    [materialized addObject:node];
    index++;
  }
#if AGENT_DEVICE_NATIVE_AX
  if (materialized.count == 2 && [elementClass(tree) isEqual:@"_UIScenePresentationView"]) {
    for (NSUInteger i = 0; i < 2; i++) {
      NSDictionary *scene = materialized[1-i];
      if ([materialized[i][@"emptySharingPid"] isEqual:scene[@"sharingPid"] ?: scene[@"filesPid"] ?: scene[@"pickerPid"]]) {
        [materialized removeObjectAtIndex:i];
        break;
      }
    }
  }
#endif
  if (!materialized && children == tree[kSnapshotChildren]) return tree;
  NSMutableDictionary *result = [tree mutableCopy];
  result[kSnapshotChildren] = materialized ?: children;
  return result;
}
@end

NSDictionary *captureSnapshotTree(id element, NSUInteger maxDepth, NSUInteger maxNodes,
                                  NSUInteger nativeLevelsHint, SnapshotElementReader reader,
                                  BOOL *truncated, SnapshotCaptureRecovery *recovery, NSError **error)
{
  SnapshotTreeCapture *capture = [SnapshotTreeCapture new];
  capture.reader = reader;
  NSUInteger firstRequestLevels = nativeLevelsHint > 0 ? MIN(nativeLevelsHint, kMaximumRequestLevels) : kMaximumRequestLevels;
  capture.acceptedDepth = MIN(maxDepth + 1, firstRequestLevels);
  capture.remainingNodes = maxNodes;
  capture.maximumNodes = maxNodes;
  NSDictionary *tree = [capture read:element depth:maxDepth + 1 error:error];
  NSDictionary *result = tree ? [capture materialize:tree depth:maxDepth + 1 nativeLevels:capture.acceptedDepth error:error] : nil;
  *truncated = capture.truncated;
  if (recovery) {
    recovery->requests = capture.requests;
    recovery->rejected = capture.rejected;
    recovery->continuations = capture.requests - capture.rejected - (tree ? 1 : 0);
    recovery->acceptedLevels = tree ? capture.acceptedDepth : 0;
  }
  return result;
}
