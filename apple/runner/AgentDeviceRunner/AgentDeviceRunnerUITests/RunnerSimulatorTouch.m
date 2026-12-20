#import "RunnerSimulatorTouch.h"

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "RunnerSimulatorContact.h"
#import "RunnerXCTestEventBridge.h"
#import <objc/message.h>

// The display UUID that a touchscreen HID service names for `displayID`, the XCTest display ID.
// A simulator runtime that gives its displays no UUID answers nil, and so do its touchscreens.
static NSString * _Nullable RunnerDisplayUUID(NSUInteger displayID) {
  Class displayClass = NSClassFromString(@"CADisplay");
  SEL displaysSelector = NSSelectorFromString(@"displays");
  SEL displayIdSelector = NSSelectorFromString(@"displayId");
  SEL uniqueIdSelector = NSSelectorFromString(@"uniqueId");
  if (displayClass == Nil || ![displayClass respondsToSelector:displaysSelector]) return nil;
  NSArray *displays = ((id (*)(id, SEL))objc_msgSend)(displayClass, displaysSelector);
  for (id display in displays) {
    if (![display respondsToSelector:displayIdSelector] || ![display respondsToSelector:uniqueIdSelector]) continue;
    if (((unsigned int (*)(id, SEL))objc_msgSend)(display, displayIdSelector) != displayID) continue;
    id uniqueId = ((id (*)(id, SEL))objc_msgSend)(display, uniqueIdSelector);
    return [uniqueId isKindOfClass:[NSString class]] ? uniqueId : nil;
  }
  return nil;
}

static NSString * _Nullable RunnerResolveTouchscreenSender(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  NSUInteger displayID,
  uint64_t *sender
) {
  NSString *selection = nil;
  NSString *failure = RunnerSelectTouchscreenSender(
    functions, client, RunnerDisplayUUID(displayID), displayID, sender, &selection);
  if (failure == nil) {
    NSLog(@"AGENT_DEVICE_RUNNER_SIMULATOR_TOUCHSCREEN display=%lu %@", (unsigned long)displayID, selection);
  }
  return failure;
}

@implementation RunnerSimulatorTouch

+ (nullable instancetype)prepareWithApplication:(id)application
                                 resolvedWindow:(id _Nullable)resolvedWindow
                                         screen:(id _Nullable * _Nonnull)screen
                                        failure:(NSString * _Nullable __autoreleasing * _Nonnull)failure {
  *failure = nil;
  *screen = nil;
  NSUInteger displayID = 0;
  id resolvedScreen = nil;
  NSString *displayError = resolvedWindow == nil
    ? RunnerResolveSoleScreen(application, &resolvedScreen, &displayID)
    : RunnerResolveWindowScreen(resolvedWindow, &resolvedScreen, &displayID);
  if (displayError != nil) {
    *failure = displayError;
    return nil;
  }
  // Only the window route hands its screen out. The sole-screen route answers nil, so its caller
  // keeps the per-command read it already caches for that box.
  if (resolvedWindow != nil) {
    *screen = resolvedScreen;
  }
  return [[self alloc] initSelectingSender:^NSString * _Nullable(
    const RunnerHIDFunctions *functions, CFTypeRef client, uint64_t *sender) {
    return RunnerResolveTouchscreenSender(functions, client, displayID, sender);
  } failure:failure];
}

- (NSString * _Nullable)dispatchSamples:(NSArray<NSDictionary<NSString *, NSNumber *> *> *)samples
                             screenSize:(CGSize)screenSize
                              touchDown:(BOOL *)touchDown {
  *touchDown = NO;
  if (samples.count < 2 || screenSize.width <= 0 || screenSize.height <= 0) {
    return @"an edge touch needs at least two samples and a measured screen";
  }
  return RunnerDispatchEdgeContact(self.functions, self.client, self.sender, samples, screenSize, touchDown);
}

- (NSString * _Nullable)dispatchScrollSamples:(NSArray<NSDictionary<NSString *, NSNumber *> *> *)samples
                                  screenSize:(CGSize)screenSize
                                   touchDown:(BOOL *)touchDown {
  *touchDown = NO;
  if (samples.count < 2 || screenSize.width <= 0 || screenSize.height <= 0) {
    return @"a scroll needs at least two samples and a measured screen";
  }
  return RunnerDispatchMovingContact(self.functions, self.client, self.sender, samples, screenSize, NO, touchDown);
}

- (NSString * _Nullable)dispatchTapAtPoint:(CGPoint)point
                                screenSize:(CGSize)screenSize
                           continuesSeries:(BOOL)continuesSeries
                                  deadline:(NSDate * _Nullable)deadline
                            missedDeadline:(BOOL *)missedDeadline
                                 touchDown:(BOOL *)touchDown {
  *touchDown = NO;
  *missedDeadline = NO;
  if (screenSize.width <= 0 || screenSize.height <= 0 || !isfinite(point.x) || !isfinite(point.y)) {
    return @"a simulator tap needs a finite point and a measured screen";
  }
  uint64_t deadlineTicks = 0;
  if (deadline != nil) {
    // A deadline already past is the earliest nonzero tick, so the contact refuses at once.
    NSTimeInterval remaining = deadline.timeIntervalSinceNow;
    deadlineTicks = remaining > 0 ? mach_absolute_time() + RunnerTicksForMs(remaining * 1000) : 1;
  }
  return RunnerDispatchTapContact(
    self.functions, self.client, self.sender, point, screenSize, continuesSeries, deadlineTicks,
    missedDeadline, touchDown);
}

@end

#endif
