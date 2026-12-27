#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <TargetConditionals.h>
#import "RunnerSimulatorHIDSender.h"

NS_ASSUME_NONNULL_BEGIN

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

// Dispatches one simulator touchscreen HID contact from inside the simulator: a tap, a controlled
// scroll without an edge mask, or an edge swipe so UIScreenEdgePanGestureRecognizer and the
// navigation back gesture can begin. XCTest synthesized touches never carry the digitizer edge mask
// that UIKit reads, and each one costs an XCTest round trip of about 280 ms; a HID tap does not.
@interface RunnerSimulatorTouch : RunnerSimulatorHIDSender

// Resolves everything the touch needs before its contact: the display that hosts the app
// (`resolvedWindow`'s display, or the sole screen when it is nil, as for XCTest synthesis), the
// IOKit HID entry points, and that display's touchscreen sender. `screen` answers the resolved
// `XCUIScreen` only for a window-routed display, so the caller normalizes its points against the
// same display it dispatches on rather than measuring another one; the sole-screen route answers
// nil, and its caller keeps its cached sole-screen read. Returns nil with `failure` set when any
// of them is missing; nothing has been sent then.
+ (nullable instancetype)prepareWithApplication:(id)application
                                 resolvedWindow:(id _Nullable)resolvedWindow
                                         screen:(id _Nullable * _Nonnull)screen
                                        failure:(NSString * _Nullable __autoreleasing * _Nonnull)failure
  NS_SWIFT_NAME(prepare(application:resolvedWindow:screen:failure:));

// Runs one contact. `samples` is the ordered { x, y, offsetMs } path of the contact in portrait
// screen points, and `screenSize` is that screen's portrait size in points. The call returns after
// the contact lifts. Returns nil on success, or the reason the touch could not be dispatched.
// `touchDown` is YES once the contact went down, so a failure with it NO reached nothing.
- (NSString * _Nullable)dispatchSamples:(NSArray<NSDictionary<NSString *, NSNumber *> *> *)samples
                             screenSize:(CGSize)screenSize
                              touchDown:(BOOL *)touchDown
  NS_SWIFT_NAME(dispatch(samples:screenSize:touchDown:));

// Follows the controlled scroll's already-eased samples without an edge mask.
// Returns nil after lift on success, or a failure reason. Once the contact goes down,
// `touchDown` stays YES even if the contact is cancelled.
- (NSString * _Nullable)dispatchScrollSamples:(NSArray<NSDictionary<NSString *, NSNumber *> *> *)samples
                                  screenSize:(CGSize)screenSize
                                   touchDown:(BOOL *)touchDown
  NS_SWIFT_NAME(dispatchScroll(samples:screenSize:touchDown:));

// Runs one stationary contact at `point`, in portrait screen points, held for 50 ms before it
// lifts. `screenSize` is that screen's portrait size in points. The call returns after the lift.
// A contact that `continuesSeries` follows the previous tap of one press series and goes down no
// sooner than 50 ms after that tap lifted; any other goes down at once. `deadline`, when given, is
// the latest time the contact may go down: one that would go down later sends nothing and sets
// `missedDeadline`. Returns nil on success; `touchDown` says whether the contact went down before
// a failure.
- (NSString * _Nullable)dispatchTapAtPoint:(CGPoint)point
                                screenSize:(CGSize)screenSize
                           continuesSeries:(BOOL)continuesSeries
                                  deadline:(NSDate * _Nullable)deadline
                            missedDeadline:(BOOL *)missedDeadline
                                 touchDown:(BOOL *)touchDown
  NS_SWIFT_NAME(dispatchTap(at:screenSize:continuesSeries:deadline:missedDeadline:touchDown:));

@end

#endif

NS_ASSUME_NONNULL_END
