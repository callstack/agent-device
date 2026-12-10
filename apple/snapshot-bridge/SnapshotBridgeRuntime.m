/*
 * The private Simulator AX reader is adapted from Meta Platforms, Inc. idb v1.5.2
 * SimulatorFrameworkBridge/AccessibilityService.m and AccessibilityRuntime.m.
 * See LICENSE.idb for the upstream notice and license.
 */

#import "SnapshotBridgeRuntime.h"
#import "SnapshotBridgeCapture.h"

#import <CoreGraphics/CoreGraphics.h>
#import <objc/message.h>
#import <objc/runtime.h>

#import <dlfcn.h>
#import <signal.h>
#import <sys/sysctl.h>
#import <unistd.h>

NSString *const kProtocolVersionKey = @"protocolVersion";
NSString *const kSourceVersionKey = @"sourceVersion";
NSString *const kRequestIdKey = @"requestId";
NSString *const kSourceVersion = SNAPSHOT_BRIDGE_SOURCE_VERSION;
const NSUInteger kProtocolVersion = SNAPSHOT_BRIDGE_PROTOCOL_VERSION;
const uint32_t kMaximumFrameBytes = 16 * 1024 * 1024;
const NSUInteger kMaximumDepth = 128;
const NSUInteger kMaximumNodes = 10000;
const NSUInteger kMaximumDurationMs = 120000;

static NSString *const kAttributeElementType = @"XC_kAXXCAttributeElementType";
static NSString *const kAttributeElementBaseType = @"XC_kAXXCAttributeElementBaseType";
static NSString *const kAttributeLabel = @"XC_kAXXCAttributeLabel";
static NSString *const kAttributeValue = @"XC_kAXXCAttributeValue";
static NSString *const kAttributePlaceholderValue = @"XC_kAXXCAttributePlaceholderValue";
static NSString *const kAttributeIdentifier = @"XC_kAXXCAttributeIdentifier";
static NSString *const kAttributeFrame = @"XC_kAXXCAttributeFrame";
static NSString *const kAttributeAutomationType = @"XC_kAXXCAttributeAutomationType";
static NSString *const kAttributeTraits = @"XC_kAXXCAttributeTraits";
static NSString *const kAttributeChildren = @"XC_kAXXCAttributeChildren";
static NSString *const kAttributeIsUserInteractionEnabled = @"XC_kAXXCAttributeIsUserInteractionEnabled";
static NSString *const kPresentationDimmingViewClass = @"UIDimmingView";
static NSString *const kSnapshotAttributes = @"UIAccessibilitySnapshotKeyAttributes";

/// The wire refusal for a reader error. A tree that changed between two reads and a foreground that
/// changed during a continuation describe the screen at that moment, so their codes are capture-scoped;
/// the other reader errors describe what this reader can read.
static NSDictionary *captureFailureResponse(NSString *requestId, SnapshotCaptureError code, NSString *message) {
  switch (code) {
    case SnapshotCaptureErrorBudgetExhausted:
      return failureResponse(requestId, @"reader_unavailable", @"continuation-budget-exhausted", message);
    case SnapshotCaptureErrorTreeChanged:
      return failureResponse(requestId, @"malformed_tree", @"snapshot-tree-changed", message);
    case SnapshotCaptureErrorForegroundOwnerChanged:
      return failureResponse(requestId, @"unsupported", @"foreground-owner-changed", message);
    case SnapshotCaptureErrorWindowGeometryUnproven:
      return failureResponse(requestId, @"unsupported", @"app-window-geometry-unproven", message);
    case SnapshotCaptureErrorMalformedContinuation:
    case SnapshotCaptureErrorContinuationElementUnavailable:
    case SnapshotCaptureErrorBoundaryChildCountUnavailable:
      return failureResponse(requestId, @"malformed_tree", @"snapshot-tree-malformed", message);
  }
  return failureResponse(requestId, @"malformed_tree", @"snapshot-tree-malformed", message);
}
static NSString *const kSnapshotChildren = @"UIAccessibilitySnapshotKeyChildren";
static NSString *const kSnapshotElement = @"UIAccessibilitySnapshotKeyElement";
static NSString *const kXctAutomationSupportPath =
    @"/Developer/Library/PrivateFrameworks/XCTAutomationSupport.framework/XCTAutomationSupport";
static NSString *const kAxRuntimePath =
    @"/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime";
static NSString *const kAccessibilityErrorKey = @"accessibility-error";

typedef NSDictionary<NSString *, id> *_Nullable (*DefaultSnapshotParametersFn)(void);
typedef NSArray<NSNumber *> *_Nullable (*AttributeNumbersForNamesFn)(NSArray<NSString *> *names);
typedef uint32_t (*AXValueGetTypeFn)(const void *value);
typedef Boolean (*AXValueGetValueFn)(const void *value, uint32_t type, void *out);
typedef bool (*AutomationEnabledFn)(void);

@interface XCTAccessibilityFramework : NSObject
- (instancetype)initForRemoteAccess;
- (nullable id)userTestingSnapshotForElement:(id)element
                                      options:(NSDictionary<NSString *, id> *)options
                                        error:(NSError **)error;
@end

@interface XCAccessibilityElement : NSObject
- (nullable void *)AXUIElement;
@end

@protocol XCAccessibilityElementFactory <NSObject>
+ (nullable XCAccessibilityElement *)elementWithProcessIdentifier:(pid_t)pid;
@end

#import "ForegroundApplicationGeometry.h"

static NSNumber *finiteNumber(double value)
{
  return isfinite(value) ? @(value) : nil;
}

static NSDictionary *_Nullable rectDictionary(CGRect rect)
{
  NSNumber *x = finiteNumber(rect.origin.x);
  NSNumber *y = finiteNumber(rect.origin.y);
  NSNumber *width = finiteNumber(rect.size.width);
  NSNumber *height = finiteNumber(rect.size.height);
  if (!x || !y || !width || !height) {
    return nil;
  }
  return @{ @"X" : x, @"Y" : y, @"Width" : width, @"Height" : height };
}

// Nothing can stop an XPC call that the accessibility server never answers. The guest bridge process
// ends itself when a read outlives its budget, and its host starts a new one. A process that serves the
// reader for other work, such as the XCTest runner, must not end itself: it defines this macro as 0
// before it includes this file, and abandons the read instead.
#ifndef SNAPSHOT_BRIDGE_WATCHDOG_ENDS_PROCESS
#define SNAPSHOT_BRIDGE_WATCHDOG_ENDS_PROCESS 1
#endif

@interface SnapshotWatchdogState : NSObject
@property(atomic) BOOL completed;
@end

@implementation SnapshotWatchdogState
@end

static dispatch_source_t startRequestWatchdog(NSUInteger durationMs, SnapshotWatchdogState *state)
{
  dispatch_source_t watchdog = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_TIMER,
      0,
      0,
      dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  dispatch_source_set_timer(
      watchdog,
      dispatch_time(DISPATCH_TIME_NOW, (uint64_t)durationMs * NSEC_PER_MSEC),
      DISPATCH_TIME_FOREVER,
      0);
  dispatch_source_set_event_handler(watchdog, ^{
#if SNAPSHOT_BRIDGE_WATCHDOG_ENDS_PROCESS
    if (!state.completed) kill(getpid(), SIGKILL);
#endif
  });
  dispatch_resume(watchdog);
  return watchdog;
}

static void finishRequestWatchdog(dispatch_source_t watchdog, SnapshotWatchdogState *state)
{
  state.completed = YES;
  dispatch_source_cancel(watchdog);
}

@implementation BridgeRuntime {
  XCTAccessibilityFramework *_framework;
  Class<XCAccessibilityElementFactory> _elementClass;
  DefaultSnapshotParametersFn _defaultSnapshotParameters;
  AttributeNumbersForNamesFn _attributeNumbersForNames;
  AXValueGetTypeFn _valueGetType;
  AXValueGetValueFn _valueGetValue;
  AutomationEnabledFn _automationEnabled;
}

- (nullable instancetype)initWithError:(NSString *_Nullable *_Nullable)error
{
  self = [super init];
  if (!self) return nil;

  dlopen(kAxRuntimePath.UTF8String, RTLD_NOW);
  dlopen(kXctAutomationSupportPath.UTF8String, RTLD_NOW);

  Class frameworkClass = objc_lookUpClass("XCTAccessibilityFramework");
  _elementClass = (Class<XCAccessibilityElementFactory>)objc_lookUpClass("XCAccessibilityElement");
  if (!frameworkClass || !_elementClass) {
    if (error) *error = @"XCTAutomationSupport accessibility classes are unavailable";
    return nil;
  }

  _framework = [(XCTAccessibilityFramework *)[frameworkClass alloc] initForRemoteAccess];
  if (!_framework || ![_framework respondsToSelector:@selector(userTestingSnapshotForElement:options:error:)]) {
    if (error) *error = @"XCTAccessibilityFramework snapshot API is unavailable";
    return nil;
  }

  _defaultSnapshotParameters = (DefaultSnapshotParametersFn)dlsym(RTLD_DEFAULT, "XCTDefaultSnapshotParameters");
  _attributeNumbersForNames = (AttributeNumbersForNamesFn)dlsym(
      RTLD_DEFAULT, "XCAXAccessibilityAttributesForStringAttributes");
  _valueGetType = (AXValueGetTypeFn)dlsym(RTLD_DEFAULT, "AXValueGetType");
  _valueGetValue = (AXValueGetValueFn)dlsym(RTLD_DEFAULT, "AXValueGetValue");
  _automationEnabled = (AutomationEnabledFn)dlsym(RTLD_DEFAULT, "_AXSAutomationEnabled");
  if (!_defaultSnapshotParameters || !_attributeNumbersForNames || !_valueGetType || !_valueGetValue) {
    if (error) *error = @"AX snapshot conversion functions are unavailable";
    return nil;
  }
  return self;
}

- (BOOL)assertAutomationMode:(BOOL)wanted
{
  Class settingsClass = NSClassFromString(@"AXSettings");
  SEL sharedInstance = NSSelectorFromString(@"sharedInstance");
  SEL setter = NSSelectorFromString(@"setAutomationEnabled:");
  if (settingsClass && [settingsClass respondsToSelector:sharedInstance]) {
    id settings = ((id (*)(id, SEL))objc_msgSend)(settingsClass, sharedInstance);
    if ([settings respondsToSelector:setter]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(settings, setter, wanted);
    }
  }
  return _automationEnabled != NULL && _automationEnabled();
}

- (nullable id<AgentDeviceForegroundElement>)primaryForegroundApplication
{
  Class<AgentDeviceForegroundElement> elementClass = (Class<AgentDeviceForegroundElement>)objc_lookUpClass("AXElement");
  if (![elementClass respondsToSelector:@selector(primaryApp)]) return nil;
  return [elementClass primaryApp];
}

static BOOL AgentDeviceApplicationHasPid(id<AgentDeviceForegroundElement> application, pid_t pid)
{
  return [application respondsToSelector:@selector(pid)] && [application pid] == pid;
}

// The snapshot API reports the frames of an app that runs in an iPadOS window relative to that
// window, so its tree cannot be placed on the screen. AXRuntime reports the primary app's window and
// the system app, which spans the screen, in one native space. A window that differs from the screen
// is refused; a runtime that cannot report either frame keeps the capture.
- (BOOL)windowOfApplicationDiffersFromScreen:(id<AgentDeviceForegroundElement>)application
{
  // The documented unknown-frame fallback: a frame that is not a usable measurement is a runtime
  // that reported nothing, not a window that differs from the screen, so the capture is kept.
  return [[self windowGeometryOfApplication:application] isEqualToString:@"windowed"];
}

// Whether the app's window fills the screen: `fullScreen` and `windowed` are measured, and `unknown`
// is a runtime that reported no usable frame for the window or the screen.
- (NSString *)windowGeometryOfApplication:(id<AgentDeviceForegroundElement>)application
{
  Class<AgentDeviceForegroundElement> elementClass = (Class<AgentDeviceForegroundElement>)objc_lookUpClass("AXElement");
  if (![elementClass respondsToSelector:@selector(systemApplication)]) return @"unknown";
  id<AgentDeviceForegroundElement> system = [elementClass systemApplication];
  if (![application respondsToSelector:@selector(frame)] || ![system respondsToSelector:@selector(frame)]) {
    return @"unknown";
  }
  CGRect window = [application frame];
  CGRect screen = [system frame];
  if (!AgentDeviceForegroundFramesAreMeasurable(window, screen)) return @"unknown";
  return AgentDeviceForegroundWindowFillsScreen(window, screen) ? @"fullScreen" : @"windowed";
}

// Names the screen's owner without reading any tree: a caller with no app yet learns which process
// to read, and the describe request that follows proves that process kept the screen.
- (NSDictionary *)foregroundOwnerForRequestId:(NSString *)requestId
{
  @try {
    // The primary app reads empty until automation mode is on, as it is for every describe request.
    [self assertAutomationMode:YES];
    id<AgentDeviceForegroundElement> application = [self primaryForegroundApplication];
    pid_t pid = [application respondsToSelector:@selector(pid)] ? [application pid] : 0;
    if (pid <= 0) {
      return failureResponse(requestId, @"unsupported", @"foreground-owner-unavailable", @"no primary foreground accessibility owner");
    }
    return @{
      kProtocolVersionKey : @(kProtocolVersion),
      kSourceVersionKey : kSourceVersion,
      kRequestIdKey : requestId ?: @"",
      @"ok" : @YES,
      @"pid" : @(pid),
      @"windowGeometry" : [self windowGeometryOfApplication:application],
    };
  } @catch (NSException *exception) {
    return failureResponse(requestId, @"reader_unavailable", @"private-api-exception", exception.reason ?: @"foreground owner read raised an exception");
  }
}

- (nullable id)jsonValue:(id)value name:(NSString *)name
{
  if (!value || value == [NSNull null]) return nil;
  // The traits word is a uint64 bit set; JSON numbers lose its high bits past 2^53, a decimal
  // string keeps every bit for the host to parse exactly.
  if ([name isEqualToString:kAttributeTraits] && [value isKindOfClass:NSNumber.class]) {
    return ((NSNumber *)value).stringValue;
  }
  if ([value isKindOfClass:NSString.class] || [value isKindOfClass:NSNumber.class]) return value;

  const void *raw = (__bridge const void *)value;
  if (_valueGetType(raw) == 3) {
    CGRect rect = CGRectZero;
    if (_valueGetValue(raw, 3, &rect)) return rectDictionary(rect);
  }
  return nil;
}

/*
 * Whether a presentation's dimming view takes touches is what separates a sheet that blocks the
 * content under it from one resting at an undimmed detent, and nothing else in the tree says so.
 * It is read for dimming views alone: requesting it for every node costs about half again the
 * capture time.
 */
- (nullable NSNumber *)userInteractionEnabledForSnapshot:(NSDictionary *)snapshot
                                                 options:(nullable NSDictionary *)options
{
  id element = snapshot[kSnapshotElement];
  NSNumber *attribute = [options[@"attributes"] firstObject];
  if (!element || ![attribute isKindOfClass:NSNumber.class]) return nil;
  @try {
    NSError *failure = nil;
    NSDictionary *read = [_framework userTestingSnapshotForElement:element options:options error:&failure];
    if (![read isKindOfClass:NSDictionary.class]) return nil;
    NSDictionary *attributes = read[kSnapshotAttributes];
    if (![attributes isKindOfClass:NSDictionary.class]) return nil;
    id value = attributes[attribute];
    return [value isKindOfClass:NSNumber.class] ? @([(NSNumber *)value boolValue]) : nil;
  } @catch (NSException *exception) {
    (void)exception;
    return nil;
  }
}

- (nullable NSDictionary *)nodeFromSnapshot:(id)snapshot
                              namesByNumber:(NSDictionary<NSNumber *, NSString *> *)namesByNumber
                         interactionOptions:(nullable NSDictionary *)interactionOptions
                                      depth:(NSUInteger)depth
                                   maxDepth:(NSUInteger)maxDepth
                                   maxNodes:(NSUInteger)maxNodes
                                      count:(NSUInteger *)count
                                  truncated:(BOOL *)truncated
                                  malformed:(BOOL *)malformed
{
  if (![snapshot isKindOfClass:NSDictionary.class]) {
    *malformed = YES;
    return nil;
  }
  if (*count >= maxNodes) {
    *truncated = YES;
    return nil;
  }
  (*count)++;

  NSDictionary *attributes = ((NSDictionary *)snapshot)[kSnapshotAttributes];
  if (![attributes isKindOfClass:NSDictionary.class]) {
    *malformed = YES;
    return nil;
  }
  NSMutableDictionary *node = [NSMutableDictionary dictionary];
  for (NSNumber *number in attributes) {
    NSString *name = namesByNumber[number];
    if (!name || [name isEqualToString:kAttributeChildren]) continue;
    id safe = [self jsonValue:attributes[number] name:name];
    if (safe) node[name] = safe;
  }
  if ([node[kAttributeElementType] isEqual:kPresentationDimmingViewClass]) {
    NSNumber *interaction = [self userInteractionEnabledForSnapshot:(NSDictionary *)snapshot
                                                            options:interactionOptions];
    if (interaction) node[kAttributeIsUserInteractionEnabled] = interaction;
  }

  NSArray *children = ((NSDictionary *)snapshot)[kSnapshotChildren];
  if (![children isKindOfClass:NSArray.class]) {
    *malformed = YES;
    return nil;
  }
  NSMutableArray *builtChildren = [NSMutableArray array];
  if (depth >= maxDepth) {
    if (children.count > 0) *truncated = YES;
  } else {
    for (id child in children) {
      NSDictionary *built = [self nodeFromSnapshot:child
                                     namesByNumber:namesByNumber
                                interactionOptions:interactionOptions
                                             depth:depth + 1
                                          maxDepth:maxDepth
                                             maxNodes:maxNodes
                                             count:count
                                         truncated:truncated
                                         malformed:malformed];
      if (built) [builtChildren addObject:built];
      if (*malformed) return nil;
      if (*truncated) break;
      if (*count >= maxNodes) {
        if (builtChildren.count < children.count) *truncated = YES;
        break;
      }
    }
  }
  node[kAttributeChildren] = builtChildren;
  return node;
}

// Whether `pid` still owns the screen, with a window measured to fill it when the read requires that
// proof: nil while the proof holds, otherwise the capture error that ends the read.
- (nullable NSError *)proofFailureForProcess:(pid_t)pid requireFullScreenWindow:(BOOL)requireFullScreenWindow
{
  id<AgentDeviceForegroundElement> owner = [self primaryForegroundApplication];
  if (!AgentDeviceApplicationHasPid(owner, pid)) {
    return [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorForegroundOwnerChanged
        userInfo:@{NSLocalizedDescriptionKey: @"foreground accessibility ownership changed during acquisition"}];
  }
  if (requireFullScreenWindow && ![[self windowGeometryOfApplication:owner] isEqualToString:@"fullScreen"]) {
    return [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorWindowGeometryUnproven
        userInfo:@{NSLocalizedDescriptionKey: @"target app window was not measured to fill the screen"}];
  }
  return nil;
}

- (nullable NSDictionary *)snapshotForProcess:(pid_t)pid
                                         read:(SnapshotBridgeRead)read
                                    requestId:(NSString *)requestId
                                   generation:(NSString *)generation
                                        error:(NSDictionary *_Nullable *_Nonnull)error
{
  NSUInteger maxDepth = read.maxDepth;
  NSUInteger maxNodes = read.maxNodes;
  NSUInteger nativeLevelsHint = read.nativeLevelsHint;
  NSUInteger maxDurationMs = read.maxDurationMs;
  BOOL requireFullScreenWindow = read.requireFullScreenWindow;
  SnapshotWatchdogState *watchdogState = [SnapshotWatchdogState new];
  dispatch_source_t watchdog = startRequestWatchdog(maxDurationMs, watchdogState);
  XCAccessibilityElement *root = [_elementClass elementWithProcessIdentifier:pid];
  if (!root) {
    if (error) *error = failureResponse(requestId, @"application_unavailable", @"application-element-missing", @"application element is unavailable");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  void *raw = [root AXUIElement];
  if (!raw) {
    if (error) *error = failureResponse(requestId, @"application_unavailable", @"application-element-missing", @"application element is unavailable");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }

  NSArray<NSString *> *names = @[
    kAttributeElementType,
    kAttributeElementBaseType,
    kAttributeLabel,
    kAttributeValue,
    kAttributePlaceholderValue,
    kAttributeIdentifier,
    kAttributeFrame,
    kAttributeAutomationType,
    kAttributeTraits,
    kAttributeChildren,
  ];
  NSArray<NSNumber *> *numbers = _attributeNumbersForNames(names);
  if (![numbers isKindOfClass:NSArray.class] || numbers.count != names.count) {
    // The placeholder attribute is optional: a runtime whose vocabulary lacks it serves the capture
    // without placeholders rather than failing every capture over a fact no consumer depends on.
    NSMutableArray<NSString *> *required = [names mutableCopy];
    [required removeObject:kAttributePlaceholderValue];
    names = required;
    numbers = _attributeNumbersForNames(names);
  }
  if (![numbers isKindOfClass:NSArray.class] || numbers.count != names.count) {
    if (error) *error = failureResponse(requestId, @"reader_unavailable", @"attribute-vocabulary-mismatch", @"AX attribute vocabulary is incompatible");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  NSMutableDictionary<NSNumber *, NSString *> *namesByNumber = [NSMutableDictionary dictionary];
  [numbers enumerateObjectsUsingBlock:^(NSNumber *number, NSUInteger index, BOOL *stop) {
    (void)stop;
    if ([number isKindOfClass:NSNumber.class]) namesByNumber[number] = names[index];
  }];
  NSMutableDictionary *options = [_defaultSnapshotParameters() mutableCopy];
  if (!options) options = [NSMutableDictionary dictionary];
  options[@"attributes"] = numbers;
  options[@"maxDepth"] = @(maxDepth);
  options[@"maxChildren"] = @(maxNodes);
  options[@"maxArrayCount"] = @(maxNodes);
  NSArray<NSNumber *> *interactionAttribute = _attributeNumbersForNames(@[ kAttributeIsUserInteractionEnabled ]);
  NSMutableDictionary *interactionOptions = nil;
  if ([interactionAttribute isKindOfClass:NSArray.class] && interactionAttribute.count == 1) {
    interactionOptions = [options mutableCopy];
    interactionOptions[@"attributes"] = interactionAttribute;
    interactionOptions[@"maxDepth"] = @0;
    interactionOptions[@"maxChildren"] = @0;
    interactionOptions[@"maxArrayCount"] = @0;
  }
  BOOL automationEnabled = [self assertAutomationMode:YES];
  NSError *runtimeError = nil;
  id snapshot = nil;
  BOOL acquisitionTruncated = NO;
  SnapshotCaptureRecovery recovery = {0, 0, 0, 0};
  @try {
    // One primary-app read answers both checks before acquisition.
    id<AgentDeviceForegroundElement> application = [self primaryForegroundApplication];
    if (!AgentDeviceApplicationHasPid(application, pid)) {
      if (error) *error = failureResponse(requestId, @"unsupported", @"foreground-owner-unverified", @"target app is not the primary foreground accessibility owner");
      finishRequestWatchdog(watchdog, watchdogState);
      return nil;
    }
    NSString *geometry = [self windowGeometryOfApplication:application];
    if ([geometry isEqualToString:@"windowed"]) {
      if (error) *error = failureResponse(requestId, @"unsupported", @"app-window-not-full-screen", @"target app window does not fill the screen");
      finishRequestWatchdog(watchdog, watchdogState);
      return nil;
    }
    // A proof-required read accepts only a window measured to fill the screen; ordinary reads keep
    // the unknown-frame fallback above.
    if (requireFullScreenWindow && ![geometry isEqualToString:@"fullScreen"]) {
      if (error) *error = failureResponse(requestId, @"unsupported", @"app-window-geometry-unproven", @"target app window was not measured to fill the screen");
      finishRequestWatchdog(watchdog, watchdogState);
      return nil;
    }
    // The check above covers the first request; every later request checks again, and so does the
    // read after acquisition.
    __block BOOL ownershipChecked = YES;
    snapshot = captureSnapshotTree((__bridge id)raw, maxDepth, maxNodes, nativeLevelsHint,
        ^id(id element, NSUInteger depth, NSUInteger nodes, NSError **captureError) {
          BOOL checked = ownershipChecked;
          ownershipChecked = NO;
          NSError *proofFailure = checked ? nil : [self proofFailureForProcess:pid requireFullScreenWindow:requireFullScreenWindow];
          if (proofFailure) {
            if (captureError) *captureError = proofFailure;
            return nil;
          }
          NSMutableDictionary *bounded = [options mutableCopy];
          bounded[@"maxDepth"] = @(depth);
          bounded[@"maxChildren"] = @(nodes);
          bounded[@"maxArrayCount"] = @(nodes);
          return [_framework userTestingSnapshotForElement:element options:bounded error:captureError];
        }, &acquisitionTruncated, &recovery, &runtimeError);
    // Whatever the acquisition returned, a target that lost the screen during it is an ownership
    // change, never a failed read, and nothing more is read from it.
    NSError *ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:requireFullScreenWindow];
    if (ownerFailure) {
      if (error) *error = captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
      finishRequestWatchdog(watchdog, watchdogState);
      return nil;
    }
  } @catch (NSException *exception) {
    if (error) *error = failureResponse(requestId, @"reader_unavailable", @"private-api-exception", exception.reason ?: @"AX snapshot raised an exception");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  if (!snapshot && [runtimeError.domain isEqualToString:SnapshotCaptureErrorDomain]) {
    if (error) *error = captureFailureResponse(requestId, (SnapshotCaptureError)runtimeError.code, runtimeError.localizedDescription);
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  if (!snapshot) {
    NSNumber *axError = runtimeError.userInfo[kAccessibilityErrorKey];
    NSInteger code = [axError respondsToSelector:@selector(integerValue)] ? axError.integerValue : runtimeError.code;
    NSString *kind = code == -25216 ? @"application_not_responding" : @"application_unavailable";
    NSString *message = runtimeError.localizedDescription ?: @"AX snapshot returned no tree";
    if (error) *error = failureResponse(requestId, kind, code == -25216 ? @"application-timeout" : @"application-server-unavailable", message);
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  BOOL truncated = NO;
  BOOL malformed = NO;
  NSUInteger count = 0;
  NSDictionary *tree = [self nodeFromSnapshot:snapshot
                                namesByNumber:namesByNumber
                           interactionOptions:interactionOptions
                                        depth:0
                                     maxDepth:maxDepth
                                        maxNodes:maxNodes
                                        count:&count
                                    truncated:&truncated
                                    malformed:&malformed];
  if (!tree) {
    if (error) *error = failureResponse(requestId, @"malformed_tree", malformed ? @"snapshot-tree-malformed" : @"snapshot-root-invalid", malformed ? @"AX snapshot contained a malformed node" : @"AX snapshot did not contain a materialized root node");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  // A proof-required read checks again after the last native read, the dimming views' interaction
  // probe included.
  NSError *finalProofFailure = nil;
  @try {
    if (requireFullScreenWindow) finalProofFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES];
  } @catch (NSException *exception) {
    if (error) *error = failureResponse(requestId, @"reader_unavailable", @"private-api-exception", exception.reason ?: @"AX snapshot raised an exception");
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  if (finalProofFailure) {
    if (error) *error = captureFailureResponse(requestId, (SnapshotCaptureError)finalProofFailure.code, finalProofFailure.localizedDescription);
    finishRequestWatchdog(watchdog, watchdogState);
    return nil;
  }
  finishRequestWatchdog(watchdog, watchdogState);
  return @{
    kProtocolVersionKey : @(kProtocolVersion),
    kSourceVersionKey : kSourceVersion,
    kRequestIdKey : requestId ?: @"",
    @"generation" : generation ?: @"",
    @"ok" : @YES,
    @"pid" : @(pid),
    @"tree" : tree,
    @"truncated" : @((BOOL)(truncated || acquisitionTruncated)),
    @"automationEnabled" : @(automationEnabled),
    @"recovery" : @{
      @"requests" : @(recovery.requests),
      @"rejected" : @(recovery.rejected),
      @"continuations" : @(recovery.continuations),
      @"acceptedLevels" : @(recovery.acceptedLevels),
    },
  };
}
@end
BridgeRuntime *sharedRuntime(NSString **error)
{
  static BridgeRuntime *runtime;
  static dispatch_once_t once;
  static NSString *setupError;
  dispatch_once(&once, ^{
    NSString *localError = nil;
    runtime = [[BridgeRuntime alloc] initWithError:&localError];
    setupError = [localError copy];
  });
  if (!runtime && error) *error = setupError ?: @"AX bridge runtime is unavailable";
  return runtime;
}

NSString *_Nullable SnapshotBridgeProcessStartTime(pid_t pid)
{
  struct kinfo_proc info;
  size_t size = sizeof(info);
  int name[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  if (sysctl(name, 4, &info, &size, NULL, 0) != 0 || size == 0 || info.kp_proc.p_pid != pid ||
      info.kp_proc.p_stat == SZOMB) {
    return nil;
  }
  struct timeval started = info.kp_proc.p_starttime;
  return [NSString stringWithFormat:@"%ld.%06d", (long)started.tv_sec, (int)started.tv_usec];
}
