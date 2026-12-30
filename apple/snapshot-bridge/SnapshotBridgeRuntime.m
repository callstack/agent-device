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
static NSString *const kAttributeCustomActions = @"XC_kAXXCAttributeCustomActions";
static NSString *const kAttributeTraits = @"XC_kAXXCAttributeTraits";
static NSString *const kAttributeChildren = @"XC_kAXXCAttributeChildren";
static NSString *const kAttributeIsUserInteractionEnabled = @"XC_kAXXCAttributeIsUserInteractionEnabled";
static NSString *const kAttributeVisiblePoint = @"XC_kAXXCAttributeVisiblePoint";
static NSString *const kAttributeResponderElement = @"XC_kAXXCAttributeResponderElement";
static NSString *const kPresentationDimmingViewClass = @"UIDimmingView";
static NSString *const kScrollIndicatorClass = @"_UIScrollViewScrollIndicator";
static const NSInteger kTableAutomationType = 26;
static const NSInteger kCollectionViewAutomationType = 32;
static const NSInteger kScrollViewAutomationType = 46;
static const NSInteger kScrollBarAutomationType = 47;
static const NSInteger kWebViewAutomationType = 58;
static const NSInteger kButtonAutomationType = 9;
static const NSInteger kLinkAutomationType = 42;
static const NSUInteger kMaxOverflowProbesTotal = 8;
static const NSTimeInterval kOverflowProbeBudgetSeconds = 0.25;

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
#if !AGENT_DEVICE_NATIVE_AX
static NSString *const kXctAutomationSupportPath =
    @"/Developer/Library/PrivateFrameworks/XCTAutomationSupport.framework/XCTAutomationSupport";
#endif
static NSString *const kAxRuntimePath =
    @"/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime";
static NSString *const kQuartzCorePath = @"/System/Library/Frameworks/QuartzCore.framework/QuartzCore";
static NSString *const kBacklightServicesPath =
    @"/System/Library/PrivateFrameworks/BacklightServices.framework/BacklightServices";
static NSString *const kAccessibilityErrorKey = @"accessibility-error";

typedef NSDictionary<NSString *, id> *_Nullable (*DefaultSnapshotParametersFn)(void);
typedef NSArray<NSNumber *> *_Nullable (*AttributeNumbersForNamesFn)(NSArray<NSString *> *names);
typedef uint32_t (*AXValueGetTypeFn)(const void *value);
typedef Boolean (*AXValueGetValueFn)(const void *value, uint32_t type, void *out);
typedef bool (*AutomationEnabledFn)(void);

#if AGENT_DEVICE_NATIVE_AX
typedef NativeAxClient SnapshotFramework;
typedef NativeAxElement SnapshotElement;
#else
@interface XCTAccessibilityFramework : NSObject
- (instancetype)initForRemoteAccess;
- (nullable id)userTestingSnapshotForElement:(id)element
                                      options:(NSDictionary<NSString *, id> *)options
                                        error:(NSError **)error;
@end

@interface XCAccessibilityElement : NSObject
- (nullable void *)AXUIElement;
@end

typedef XCTAccessibilityFramework SnapshotFramework;
typedef XCAccessibilityElement SnapshotElement;
#endif

@protocol SnapshotElementFactory <NSObject>
+ (nullable SnapshotElement *)elementWithProcessIdentifier:(pid_t)pid;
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

static NSDictionary *_Nullable pointDictionary(CGPoint point)
{
  NSNumber *x = finiteNumber(point.x);
  NSNumber *y = finiteNumber(point.y);
  if (!x || !y) return nil;
  return @{ @"X" : x, @"Y" : y };
}

static BOOL readNodeRect(NSDictionary *node, CGRect *out)
{
  NSDictionary *box = node[kAttributeFrame];
  CGRect rect = CGRectNull;
  if (![box isKindOfClass:NSDictionary.class] ||
      !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)box, &rect) ||
      CGRectIsNull(rect) || CGRectIsEmpty(rect) ||
      !isfinite(rect.origin.x) || !isfinite(rect.origin.y) ||
      !isfinite(rect.size.width) || !isfinite(rect.size.height)) {
    return NO;
  }
  *out = rect;
  return YES;
}

static BOOL hasNonEmptyString(id value)
{
  return [value isKindOfClass:NSString.class] && ((NSString *)value).length > 0;
}

static BOOL isOverflowScrollContainer(NSDictionary *node)
{
  NSNumber *automation = node[kAttributeAutomationType];
  if ([automation isKindOfClass:NSNumber.class]) {
    NSInteger value = automation.integerValue;
    if (value == kScrollViewAutomationType || value == kTableAutomationType || value == kCollectionViewAutomationType) {
      return YES;
    }
  }
  NSString *type = node[kAttributeElementType];
  return [type isEqualToString:@"ScrollView"] || [type isEqualToString:@"Table"] || [type isEqualToString:@"CollectionView"];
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

@protocol AgentDeviceDisplay <NSObject>
+ (nullable NSArray<id<AgentDeviceDisplay>> *)displays;
+ (nullable id<AgentDeviceDisplay>)mainDisplay;
- (long)displayType;
- (unsigned)displayId;
- (CGSize)nativeSize;
- (unsigned long)pointScale;
- (void)update;
- (nullable NSString *)currentOrientation;
@end

@protocol AgentDeviceBacklight <NSObject>
+ (nullable id)referenceForCADisplay:(id)display;
+ (nullable id<AgentDeviceBacklight>)sharedBacklightForDisplay:(id)reference;
- (long)backlightState;
@end

static const long kBuiltInDisplayType = 0;
// BLSBacklightState: off, then the three states in which the panel shows content.
static const long kBacklightOff = 0;
static const long kBacklightLastLitState = 3;

@implementation SnapshotBridgePanel
@end

// The panel of an unfolded device that `window` fills, or nil when the panels do not prove one. The
// system app keeps the primary panel's box while that panel is dark, so the box against the panel's
// points gives the scale of the AXRuntime frames. During a fold both panels are lit.
static SnapshotBridgePanel *_Nullable litSecondaryPanel(NSArray<SnapshotBridgePanel *> *_Nullable panels,
                                                        CGRect window, CGRect systemFrame)
{
  SnapshotBridgePanel *primary = nil;
  SnapshotBridgePanel *lit = nil;
  for (SnapshotBridgePanel *panel in panels) {
    if (panel.primary) primary = panel;
    if (!panel.lit) continue;
    if (lit) return nil;
    lit = panel;
  }
  if (!primary || !lit || lit == primary) return nil;
  CGFloat scale = primary.points.width / systemFrame.size.width;
  CGRect primaryFrame = CGRectMake(0, 0, primary.points.width / scale, primary.points.height / scale);
  CGRect litFrame = CGRectMake(0, 0, lit.points.width / scale, lit.points.height / scale);
  return AgentDeviceForegroundWindowFillsScreen(systemFrame, primaryFrame) &&
      AgentDeviceForegroundWindowFillsScreen(window, litFrame) ? lit : nil;
}

static BOOL firstWindowSpans(NSDictionary *tree, CGSize points)
{
  NSDictionary *box = [tree[kAttributeChildren] firstObject][kAttributeFrame];
  CGRect window = CGRectNull;
  return box && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)box, &window) &&
      AgentDeviceForegroundWindowFillsScreen(window, (CGRect){CGPointZero, points});
}

// XCUIElementTypeKeyboard, and the is-editing trait that XCTest reads as keyboard focus.
static const NSInteger kKeyboardAutomationType = 19;
static const unsigned long long kKeyboardFocusTrait = 1ULL << 21;

static BOOL treeHasKeyboardWithoutFocus(NSDictionary *tree)
{
  BOOL keyboard = NO;
  NSMutableArray<NSDictionary *> *pending = [NSMutableArray arrayWithObject:tree];
  while (pending.count > 0) {
    NSDictionary *node = pending.lastObject;
    [pending removeLastObject];
    if (strtoull([node[kAttributeTraits] description].UTF8String ?: "0", NULL, 10) & kKeyboardFocusTrait) return NO;
    keyboard = keyboard || [node[kAttributeAutomationType] isEqual:@(kKeyboardAutomationType)];
    [pending addObjectsFromArray:node[kAttributeChildren] ?: @[]];
  }
  return keyboard;
}

@implementation BridgeRuntime {
  SnapshotFramework *_framework;
  Class<SnapshotElementFactory> _elementClass;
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
#if AGENT_DEVICE_NATIVE_AX
  _elementClass = (Class<SnapshotElementFactory>)NativeAxElement.class;
  _framework = [[NativeAxClient alloc] initForRemoteAccess];
  _defaultSnapshotParameters = NativeAxDefaultSnapshotParameters;
  _attributeNumbersForNames = NativeAxAttributeNumbers;
#else
  dlopen(kXctAutomationSupportPath.UTF8String, RTLD_NOW);

  Class frameworkClass = objc_lookUpClass("XCTAccessibilityFramework");
  _elementClass = (Class<SnapshotElementFactory>)objc_lookUpClass("XCAccessibilityElement");
  if (!frameworkClass || !_elementClass) {
    if (error) *error = @"XCTAutomationSupport accessibility classes are unavailable";
    return nil;
  }

  _framework = [(XCTAccessibilityFramework *)[frameworkClass alloc] initForRemoteAccess];
  _defaultSnapshotParameters = (DefaultSnapshotParametersFn)dlsym(RTLD_DEFAULT, "XCTDefaultSnapshotParameters");
  _attributeNumbersForNames = (AttributeNumbersForNamesFn)dlsym(
      RTLD_DEFAULT, "XCAXAccessibilityAttributesForStringAttributes");
#endif
  if (!_framework || ![_framework respondsToSelector:@selector(userTestingSnapshotForElement:options:error:)]) {
    if (error) *error = @"Accessibility snapshot API is unavailable";
    return nil;
  }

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
// the system app, which spans the screen, in one native space: `fullScreen` and `windowed` are
// measured, and `unknown` is a runtime that reported no usable frame for the window or the screen.
// A windowed app is refused; an ordinary read keeps an unknown one. An unfolded device shows the app
// on a panel that the system app does not span, so only a mismatch reads the panels.
- (NSString *)windowGeometryOfApplication:(id<AgentDeviceForegroundElement>)application
                          secondaryPanel:(SnapshotBridgePanel *_Nullable *_Nullable)secondaryPanel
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
  if (AgentDeviceForegroundWindowFillsScreen(window, screen)) return @"fullScreen";
  SnapshotBridgePanel *panel = litSecondaryPanel([self builtInPanels], window, screen);
  if (!panel) return @"windowed";
  if (secondaryPanel) {
    panel.turned = [self contentIsTurnedOnPanel:panel];
    *secondaryPanel = panel;
  }
  return @"fullScreen";
}

- (BOOL)contentIsTurnedOnPanel:(SnapshotBridgePanel *)panel
{
  // CADisplay caches the orientation until an update, and the guest runs no run loop to deliver one.
  id<AgentDeviceDisplay> display = panel.display;
  @try {
    if (![display respondsToSelector:@selector(update)] || ![display respondsToSelector:@selector(currentOrientation)]) return NO;
    [display update];
    return [@[@"rot90", @"rot270"] containsObject:[display currentOrientation] ?: @""];
  } @catch (NSException *exception) {
    (void)exception;
    return NO;
  }
}

- (nullable NSArray<SnapshotBridgePanel *> *)builtInPanels
{
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    dlopen(kQuartzCorePath.UTF8String, RTLD_NOW);
    dlopen(kBacklightServicesPath.UTF8String, RTLD_NOW);
  });
  Class<AgentDeviceDisplay> displayClass = (Class<AgentDeviceDisplay>)objc_lookUpClass("CADisplay");
  Class<AgentDeviceBacklight> referenceClass = (Class<AgentDeviceBacklight>)objc_lookUpClass("BLSDisplayReference");
  Class<AgentDeviceBacklight> backlightClass = (Class<AgentDeviceBacklight>)objc_lookUpClass("BLSBacklight");
  @try {
    id<AgentDeviceDisplay> mainDisplay = [displayClass mainDisplay];
    NSMutableArray<SnapshotBridgePanel *> *panels = [NSMutableArray array];
    for (id<AgentDeviceDisplay> display in [displayClass displays]) {
      if ([display displayType] != kBuiltInDisplayType) continue;
      id reference = [referenceClass referenceForCADisplay:display];
      id<AgentDeviceBacklight> backlight = reference ? [backlightClass sharedBacklightForDisplay:reference] : nil;
      long state = backlight ? [backlight backlightState] : -1;
      if (state < kBacklightOff || state > kBacklightLastLitState) return nil;
      SnapshotBridgePanel *panel = [SnapshotBridgePanel new];
      panel.displayId = [display displayId];
      CGFloat pointScale = [display pointScale];
      panel.points = CGSizeMake([display nativeSize].width / pointScale, [display nativeSize].height / pointScale);
      if (!panel.displayId || !AgentDeviceForegroundFrameIsMeasurable((CGRect){CGPointZero, panel.points})) return nil;
      panel.primary = [display isEqual:mainDisplay];
      panel.lit = state != kBacklightOff;
      panel.display = display;
      [panels addObject:panel];
    }
    return panels.count > 0 ? panels : nil;
  } @catch (NSException *exception) {
    (void)exception;
    return nil;
  }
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
      @"windowGeometry" : [self windowGeometryOfApplication:application secondaryPanel:NULL],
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

- (BOOL)visiblePointForElement:(id)element options:(NSDictionary *)options point:(CGPoint *)out
{
  NSNumber *attribute = [options[@"attributes"] firstObject];
  if (!element || ![attribute isKindOfClass:NSNumber.class]) return NO;
  @try {
    NSDictionary *read = [_framework userTestingSnapshotForElement:element options:options error:NULL];
    if (![read isKindOfClass:NSDictionary.class]) return NO;
    NSDictionary *attributes = read[kSnapshotAttributes];
    id value = [attributes isKindOfClass:NSDictionary.class] ? attributes[attribute] : nil;
    if (!value || value == [NSNull null]) return NO;
    const void *raw = (__bridge const void *)value;
    CGPoint point = CGPointZero;
    if (_valueGetType(raw) != 1 || !_valueGetValue(raw, 1, &point) ||
        !isfinite(point.x) || !isfinite(point.y)) {
      return NO;
    }
    *out = point;
    return YES;
  } @catch (NSException *exception) {
    (void)exception;
    return NO;
  }
}

/*
 * A scroll container with clipsToBounds = false can render and accept touches on descendants outside
 * its own frame. Probe interactive or named descendants whose on-screen frame lies completely outside
 * the nearest enclosing scroll container; round-robin gives every scroll container one probe first,
 * and one miss ends probing for that scroll container.
 */
- (void)annotateOverflowVisiblePointsInTree:(NSMutableDictionary *)tree
                                   elements:(NSMapTable<NSMutableDictionary *, id> *)elementsByNode
                                    options:(nullable NSDictionary *)visiblePointOptions
{
  if (!visiblePointOptions) return;
  CGRect screen = CGRectZero;
  NSMutableArray<NSMutableDictionary *> *flatNodes = [NSMutableArray array];
  NSMutableArray<NSNumber *> *flatDepths = [NSMutableArray array];
  NSMutableArray<NSMutableDictionary *> *stackNodes = [NSMutableArray arrayWithObject:tree];
  NSMutableArray<NSNumber *> *stackDepths = [NSMutableArray arrayWithObject:@0];

  while (stackNodes.count > 0) {
    NSMutableDictionary *node = stackNodes.lastObject;
    NSUInteger depth = stackDepths.lastObject.unsignedIntegerValue;
    [stackNodes removeLastObject];
    [stackDepths removeLastObject];
    [flatNodes addObject:node];
    [flatDepths addObject:@(depth)];

    if (CGRectIsEmpty(screen)) {
      NSString *type = node[kAttributeElementType];
      NSNumber *automation = node[kAttributeAutomationType];
      BOOL isRoot = [type isEqualToString:@"UIApplication"] || [type isEqualToString:@"UIWindow"] ||
          [type isEqualToString:@"Application"] || [type isEqualToString:@"Window"] ||
          ([automation isKindOfClass:NSNumber.class] && (automation.integerValue == 2 || automation.integerValue == 4));
      CGRect frame = CGRectZero;
      if (isRoot && readNodeRect(node, &frame)) screen = frame;
    }

    NSArray *children = node[kAttributeChildren];
    for (NSInteger i = (NSInteger)children.count - 1; i >= 0; i--) {
      NSMutableDictionary *child = children[(NSUInteger)i];
      if ([child isKindOfClass:NSMutableDictionary.class]) {
        [stackNodes addObject:child];
        [stackDepths addObject:@(depth + 1)];
      }
    }
  }
  if (CGRectIsEmpty(screen) || flatNodes.count == 0) return;

  NSMutableArray<NSNumber *> *scrollerNodeIndexes = [NSMutableArray array];
  NSMutableArray<NSMutableArray<NSNumber *> *> *candidatesByScroller = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openDepths = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openNearestSlot = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openSkips = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openCoveredSlot = [NSMutableArray array];

  for (NSUInteger at = 0; at < flatNodes.count; at++) {
    NSUInteger depth = flatDepths[at].unsignedIntegerValue;
    while (openDepths.count > 0 && openDepths.lastObject.unsignedIntegerValue >= depth) {
      [openDepths removeLastObject];
      [openNearestSlot removeLastObject];
      [openSkips removeLastObject];
      [openCoveredSlot removeLastObject];
    }

    NSDictionary *node = flatNodes[at];
    NSString *type = node[kAttributeElementType];
    NSNumber *automation = node[kAttributeAutomationType];
    NSInteger autoType = [automation isKindOfClass:NSNumber.class] ? automation.integerValue : -1;
    BOOL skip = (openSkips.count > 0 && openSkips.lastObject.boolValue) ||
        autoType == kWebViewAutomationType || [type isEqualToString:@"WebView"];
    BOOL indicator = [type isEqualToString:kScrollIndicatorClass] || autoType == kScrollBarAutomationType;
    CGRect frame = CGRectZero;
    BOOL hasFrame = readNodeRect(node, &frame);
    CGRect onScreen = hasFrame ? CGRectIntersection(frame, screen) : CGRectNull;
    BOOL onScreenValid = !CGRectIsNull(onScreen) && !CGRectIsEmpty(onScreen);

    NSInteger nearestSlot = openNearestSlot.count > 0 ? openNearestSlot.lastObject.integerValue : -1;
    NSInteger coveredSlot = openCoveredSlot.count > 0 ? openCoveredSlot.lastObject.integerValue : -1;
    if (!skip && !indicator && onScreenValid && nearestSlot >= 0 && coveredSlot != nearestSlot) {
      BOOL interactive = autoType == kButtonAutomationType || autoType == kLinkAutomationType ||
          autoType == 40 || autoType == 41 || autoType == 12 || autoType == 10 ||
          autoType == 45 || autoType == 49 || autoType == 50 || autoType == 52;
      BOOL named = hasNonEmptyString(node[kAttributeIdentifier]) ||
          hasNonEmptyString(node[kAttributeLabel]);
      CGRect scrollerFrame = CGRectZero;
      if ((interactive || named) &&
          readNodeRect(flatNodes[scrollerNodeIndexes[(NSUInteger)nearestSlot].unsignedIntegerValue], &scrollerFrame) &&
          !CGRectIntersectsRect(scrollerFrame, onScreen)) {
        [candidatesByScroller[(NSUInteger)nearestSlot] addObject:@(at)];
        if (interactive) coveredSlot = nearestSlot;
      }
    }

    if (!skip && hasFrame && onScreenValid && isOverflowScrollContainer(node)) {
      nearestSlot = (NSInteger)scrollerNodeIndexes.count;
      coveredSlot = -1;
      [scrollerNodeIndexes addObject:@(at)];
      [candidatesByScroller addObject:[NSMutableArray array]];
    }
    [openDepths addObject:@(depth)];
    [openNearestSlot addObject:@(nearestSlot)];
    [openSkips addObject:@(skip)];
    [openCoveredSlot addObject:@(coveredSlot)];
  }

  NSUInteger maxLen = 0;
  for (NSArray *list in candidatesByScroller) {
    if (list.count > maxLen) maxLen = list.count;
  }
  if (maxLen == 0) return;

  CFAbsoluteTime probeDeadline = CFAbsoluteTimeGetCurrent() + kOverflowProbeBudgetSeconds;
  NSMutableSet<NSNumber *> *missedScrollers = [NSMutableSet set];
  NSUInteger readsSent = 0;

  for (NSUInteger round = 0; round < maxLen && readsSent < kMaxOverflowProbesTotal; round++) {
    for (NSUInteger s = 0; s < scrollerNodeIndexes.count && readsSent < kMaxOverflowProbesTotal; s++) {
      if (CFAbsoluteTimeGetCurrent() >= probeDeadline) return;
      NSNumber *slotKey = @(s);
      if ([missedScrollers containsObject:slotKey]) continue;
      NSArray<NSNumber *> *list = candidatesByScroller[s];
      if (round >= list.count) continue;

      NSMutableDictionary *candidate = flatNodes[list[round].unsignedIntegerValue];
      id element = [elementsByNode objectForKey:candidate];
      if (!element) continue;

      CGRect candidateFrame = CGRectZero;
      CGRect scrollerFrame = CGRectZero;
      if (!readNodeRect(candidate, &candidateFrame) ||
          !readNodeRect(flatNodes[scrollerNodeIndexes[s].unsignedIntegerValue], &scrollerFrame)) {
        continue;
      }

      readsSent += 1;
      CGPoint point = CGPointZero;
      if ([self visiblePointForElement:element options:visiblePointOptions point:&point] &&
          CGRectContainsPoint(screen, point) &&
          CGRectContainsPoint(candidateFrame, point) &&
          !CGRectContainsPoint(scrollerFrame, point)) {
        NSDictionary *encoded = pointDictionary(point);
        if (encoded) candidate[kAttributeVisiblePoint] = encoded;
      } else {
        [missedScrollers addObject:slotKey];
      }
    }
  }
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
  id element = SnapshotNodeElement(snapshot);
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

/*
 * An accessible container hides a focused input inside it, and then the app names the container as its
 * responder (#6053). The attribute is read only for a tree that has a keyboard and no focused node, so
 * an ordinary capture makes no extra request.
 */
- (BOOL)appHidesFocusedInputFromTree:(NSDictionary *)tree application:(id)application options:(NSDictionary *)options
{
  if (!treeHasKeyboardWithoutFocus(tree)) return NO;
  NSArray<NSNumber *> *numbers = _attributeNumbersForNames(@[ kAttributeResponderElement ]);
  if (![numbers isKindOfClass:NSArray.class] || numbers.count != 1) return NO;
  NSMutableDictionary *responderOptions = [options mutableCopy];
  responderOptions[@"attributes"] = numbers;
  responderOptions[@"maxDepth"] = @0;
  responderOptions[@"maxChildren"] = @0;
  responderOptions[@"maxArrayCount"] = @0;
  @try {
    NSDictionary *read = [_framework userTestingSnapshotForElement:application options:responderOptions error:NULL];
    NSDictionary *attributes = [read isKindOfClass:NSDictionary.class] ? read[kSnapshotAttributes] : nil;
    id responder = [attributes isKindOfClass:NSDictionary.class] ? attributes[numbers.firstObject] : nil;
    return responder && responder != [NSNull null] && ![responder isEqual:application];
  } @catch (NSException *exception) {
    (void)exception;
    return NO;
  }
}

- (NSMutableDictionary *)nodeFromSnapshot:(NSDictionary *)snapshot
                            namesByNumber:(NSDictionary<NSNumber *, NSString *> *)namesByNumber
                       interactionOptions:(nullable NSDictionary *)interactionOptions
                                 elements:(nullable NSMapTable<NSMutableDictionary *, id> *)elementsByNode
{
  NSDictionary *attributes = snapshot[kSnapshotAttributes];
  NSMutableDictionary *node = [NSMutableDictionary dictionary];
  for (NSNumber *number in attributes) {
    NSString *name = namesByNumber[number];
    if (!name) continue;
    if ([name isEqual:kAttributeCustomActions]) {
      // The AX dictionaries also contain activation points and opaque identifiers.
      // Only names belong on the wire. The tree and response byte limits still apply.
      NSMutableArray *names = [NSMutableArray array];
      if ([attributes[number] isKindOfClass:NSArray.class]) {
        for (id action in attributes[number]) {
          if (![action isKindOfClass:NSDictionary.class]) continue;
          id title = action[@"CustomActionName"];
          if ([title isKindOfClass:NSString.class] && [title length]) [names addObject:title];
        }
      }
      if (names.count) node[name] = names;
      continue;
    }
    id safe = [self jsonValue:attributes[number] name:name];
    if (safe) node[name] = safe;
  }
  if ([node[kAttributeElementType] isEqual:kPresentationDimmingViewClass]) {
    NSNumber *interaction = [self userInteractionEnabledForSnapshot:snapshot options:interactionOptions];
    if (interaction) node[kAttributeIsUserInteractionEnabled] = interaction;
  }
  id ownElement = SnapshotNodeElement(snapshot);
  if (ownElement) [elementsByNode setObject:ownElement forKey:node];

  NSArray *children = snapshot[kSnapshotChildren];
  NSMutableArray *builtChildren = [NSMutableArray arrayWithCapacity:children.count];
  NSMapTable<id, NSDictionary *> *builtByElement = children.count > 1 ? [NSMapTable strongToStrongObjectsMapTable] : nil;
  for (NSDictionary *child in children) {
    NSMutableDictionary *built = [self nodeFromSnapshot:child
                                          namesByNumber:namesByNumber
                                     interactionOptions:interactionOptions
                                               elements:elementsByNode];
    // An app can list one element twice under one parent. Only equal element references prove that:
    // distinct controls can share every published fact.
    id element = SnapshotNodeElement(child);
    if (element) {
      if ([[builtByElement objectForKey:element] isEqual:built]) continue;
      [builtByElement setObject:built forKey:element];
    }
    [builtChildren addObject:built];
  }
#if AGENT_DEVICE_NATIVE_AX
  if (snapshot[@"pickerPid"]) node[@"pickerPid"] = snapshot[@"pickerPid"];
  if (snapshot[@"filesPid"]) node[@"filesPid"] = snapshot[@"filesPid"];
  if (snapshot[@"sharingPid"]) node[@"sharingPid"] = snapshot[@"sharingPid"];
  NSNumber *pid = snapshot[@"webContentPid"];
  if (pid) {
    node[@"webContentPid"] = pid;
    NSDictionary *wrapper = [builtChildren.firstObject[kAttributeChildren] firstObject];
    NSDictionary *frame = wrapper[kAttributeFrame];
    NSDictionary *hostFrame = node[kAttributeFrame];
    CGRect box, host;
    if (frame && hostFrame && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)frame, &box) &&
        CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)hostFrame, &host) &&
        !CGPointEqualToPoint(box.origin, host.origin) && !CGPointEqualToPoint(box.origin, CGPointZero) &&
        [self verifyScrolledPage:snapshot host:host pid:pid.intValue]) node[@"webScreenCoordinates"] = @YES;
  }
#endif
  node[kAttributeChildren] = builtChildren;
  return node;
}

// Whether `pid` still owns the screen, with a window measured to fill the panel that the read accepted
// (`secondaryPanel`, or the system app's screen when nil) when the read requires that proof: nil while the proof holds, otherwise the capture error that ends the read.
- (nullable NSError *)proofFailureForProcess:(pid_t)pid
                    requireFullScreenWindow:(BOOL)requireFullScreenWindow
                             secondaryPanel:(nullable SnapshotBridgePanel *)secondaryPanel
{
  id<AgentDeviceForegroundElement> owner = [self primaryForegroundApplication];
  if (!AgentDeviceApplicationHasPid(owner, pid)) {
    return [NSError errorWithDomain:SnapshotCaptureErrorDomain code:SnapshotCaptureErrorForegroundOwnerChanged
        userInfo:@{NSLocalizedDescriptionKey: @"foreground accessibility ownership changed during acquisition"}];
  }
  SnapshotBridgePanel *current = nil;
  if (requireFullScreenWindow &&
      (![[self windowGeometryOfApplication:owner secondaryPanel:&current] isEqualToString:@"fullScreen"] ||
       current.displayId != secondaryPanel.displayId || current.turned != secondaryPanel.turned)) {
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
  SnapshotWatchdogState *state = [SnapshotWatchdogState new];
  dispatch_source_t watchdog = startRequestWatchdog(read.maxDurationMs, state);
  @try {
    return [self readSnapshotForProcess:pid options:read requestId:requestId generation:generation error:error];
  } @finally {
    state.completed = YES;
    dispatch_source_cancel(watchdog);
  }
}

- (nullable NSDictionary *)readSnapshotForProcess:(pid_t)pid
                                         options:(SnapshotBridgeRead)read
                                       requestId:(NSString *)requestId
                                      generation:(NSString *)generation
                                           error:(NSDictionary *_Nullable *_Nonnull)error
{
  NSUInteger maxDepth = read.maxDepth;
  NSUInteger maxNodes = read.maxNodes;
  NSUInteger nativeLevelsHint = read.nativeLevelsHint;
  BOOL requireFullScreenWindow = read.requireFullScreenWindow;
  SnapshotElement *root = [_elementClass elementWithProcessIdentifier:pid];
  if (!root) {
    *error = failureResponse(requestId, @"application_unavailable", @"application-element-missing", @"application element is unavailable");
    return nil;
  }
  void *raw = [root AXUIElement];
  if (!raw) {
    *error = failureResponse(requestId, @"application_unavailable", @"application-element-missing", @"application element is unavailable");
    return nil;
  }

  // AX supplies the tree in UIAccessibilitySnapshotKeyChildren. Requesting the children
  // attribute as well makes the app build a second list of element references at every node.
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
  ];
  if (read.customActions) names = [names arrayByAddingObject:kAttributeCustomActions];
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
    *error = failureResponse(requestId, @"reader_unavailable", @"attribute-vocabulary-mismatch", @"AX attribute vocabulary is incompatible");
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
  NSArray<NSNumber *> *visiblePointAttribute = _attributeNumbersForNames(@[ kAttributeVisiblePoint ]);
  NSMutableDictionary *visiblePointOptions = nil;
  if ([visiblePointAttribute isKindOfClass:NSArray.class] && visiblePointAttribute.count == 1) {
    visiblePointOptions = [options mutableCopy];
    visiblePointOptions[@"attributes"] = visiblePointAttribute;
    visiblePointOptions[@"maxDepth"] = @0;
    visiblePointOptions[@"maxChildren"] = @0;
    visiblePointOptions[@"maxArrayCount"] = @0;
  }
  BOOL automationEnabled = [self assertAutomationMode:YES];
  NSError *runtimeError = nil;
  NSDictionary *snapshot = nil;
  BOOL acquisitionTruncated = NO;
  SnapshotCaptureRecovery recovery = {0, 0, 0, 0};
  SnapshotBridgePanel *secondaryPanel = nil;
  @try {
    // One primary-app read answers both checks before acquisition.
    id<AgentDeviceForegroundElement> application = [self primaryForegroundApplication];
    if (!AgentDeviceApplicationHasPid(application, pid)) {
      *error = failureResponse(requestId, @"unsupported", @"foreground-owner-unverified", @"target app is not the primary foreground accessibility owner");
      return nil;
    }
    NSString *geometry = [self windowGeometryOfApplication:application secondaryPanel:&secondaryPanel];
    if ([geometry isEqualToString:@"windowed"]) {
      *error = failureResponse(requestId, @"unsupported", @"app-window-not-full-screen", @"target app window does not fill the screen");
      return nil;
    }
    // A proof-required read accepts only a window measured to fill the screen; ordinary reads keep
    // the unknown-frame fallback above.
    if (requireFullScreenWindow && ![geometry isEqualToString:@"fullScreen"]) {
      *error = failureResponse(requestId, @"unsupported", @"app-window-geometry-unproven", @"target app window was not measured to fill the screen");
      return nil;
    }
    // A fold moves the app to the other panel, so a tree from a secondary panel needs the proof that
    // the app still fills that panel after each read.
    if (secondaryPanel) requireFullScreenWindow = YES;
    // The check above covers the first request; every later request checks again, and so does the
    // read after acquisition.
    __block BOOL ownershipChecked = YES;
    snapshot = captureSnapshotTree((__bridge id)raw, maxDepth, maxNodes, nativeLevelsHint,
        ^id(id element, NSUInteger depth, NSUInteger nodes, NSError **captureError) {
          BOOL checked = ownershipChecked;
          ownershipChecked = NO;
          NSError *proofFailure = checked ? nil : [self proofFailureForProcess:pid requireFullScreenWindow:requireFullScreenWindow secondaryPanel:secondaryPanel];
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
    NSError *ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:requireFullScreenWindow secondaryPanel:secondaryPanel];
    if (ownerFailure) {
      *error = captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
      return nil;
    }
  } @catch (NSException *exception) {
    *error = failureResponse(requestId, @"reader_unavailable", @"private-api-exception", exception.reason ?: @"AX snapshot raised an exception");
    return nil;
  }
#if AGENT_DEVICE_NATIVE_AX
  if (!snapshot && [runtimeError.domain isEqualToString:@"agent-device.web-content"]) {
    *error = failureResponse(requestId, @"unsupported", @"web-content-pending", @"WebContent accessibility is not ready");
    return nil;
  }
#endif
  if (!snapshot && [runtimeError.domain isEqualToString:SnapshotCaptureErrorDomain]) {
    *error = captureFailureResponse(requestId, (SnapshotCaptureError)runtimeError.code, runtimeError.localizedDescription);
    return nil;
  }
  if (!snapshot) {
    NSNumber *axError = runtimeError.userInfo[kAccessibilityErrorKey];
    NSInteger code = [axError respondsToSelector:@selector(integerValue)] ? axError.integerValue : runtimeError.code;
    NSString *kind = code == -25216 ? @"application_not_responding" : @"application_unavailable";
    NSString *message = runtimeError.localizedDescription ?: @"AX snapshot returned no tree";
    *error = failureResponse(requestId, kind, code == -25216 ? @"application-timeout" : @"application-server-unavailable", message);
    return nil;
  }
  NSMapTable<NSMutableDictionary *, id> *elementsByNode =
      [NSMapTable mapTableWithKeyOptions:NSPointerFunctionsObjectPointerPersonality valueOptions:NSPointerFunctionsStrongMemory];
  NSMutableDictionary *tree = [self nodeFromSnapshot:snapshot
                                       namesByNumber:namesByNumber
                                  interactionOptions:interactionOptions
                                            elements:elementsByNode];
  [self annotateOverflowVisiblePointsInTree:tree elements:elementsByNode options:visiblePointOptions];
  // The AXRuntime frames and the app's root box stay upright when the interface turns; the app's
  // windows turn. A secondary panel's tree is placed only when its first window spans the panel as it is
  // turned. The nodes below a turned window use its space, so the root then takes that window's box.
  CGSize shown = secondaryPanel.points;
  if (secondaryPanel.turned) shown = CGSizeMake(shown.height, shown.width);
  if (secondaryPanel && !firstWindowSpans(tree, shown)) {
    *error = failureResponse(requestId, @"unsupported", @"window-coordinate-space-unresolved", @"target app window does not span the lit panel");
    return nil;
  }
  // A cut tree can lose a focused node on its own, so only a complete tree is evidence. A caller that
  // requires the full-screen proof has no runner to switch to, so it keeps the tree. Read the request:
  // the local variable is also set for a secondary panel, whose caller can switch.
  if (!read.requireFullScreenWindow && !acquisitionTruncated && [self appHidesFocusedInputFromTree:tree application:(__bridge id)raw options:options]) {
    *error = failureResponse(requestId, @"unsupported", @"keyboard-focus-outside-tree", @"a keyboard is visible and no captured element holds focus");
    return nil;
  }
  if (secondaryPanel.turned) {
    NSMutableDictionary *turnedTree = [tree mutableCopy];
    turnedTree[kAttributeFrame] = [tree[kAttributeChildren] firstObject][kAttributeFrame];
    tree = turnedTree;
  }
  // A proof-required read checks again after the last native read, the dimming views' interaction
  // probe included.
  NSError *finalProofFailure = nil;
  @try {
    if (requireFullScreenWindow) finalProofFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES secondaryPanel:secondaryPanel];
  } @catch (NSException *exception) {
    *error = failureResponse(requestId, @"reader_unavailable", @"private-api-exception", exception.reason ?: @"AX snapshot raised an exception");
    return nil;
  }
  if (finalProofFailure) {
    *error = captureFailureResponse(requestId, (SnapshotCaptureError)finalProofFailure.code, finalProofFailure.localizedDescription);
    return nil;
  }
  return @{
    kProtocolVersionKey : @(kProtocolVersion),
    kSourceVersionKey : kSourceVersion,
    kRequestIdKey : requestId ?: @"",
    @"generation" : generation ?: @"",
    @"ok" : @YES,
    @"pid" : @(pid),
    @"tree" : tree,
    @"truncated" : @(acquisitionTruncated),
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
