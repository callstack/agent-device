#import <Foundation/Foundation.h>
#import <TargetConditionals.h>
#import "RunnerSimulatorHIDSender.h"

NS_ASSUME_NONNULL_BEGIN

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

// Presses keys on the simulator's keyboard HID service from inside the simulator. UIKit handles
// them as hardware key presses, so the focused responder runs its edit callbacks as it does for a
// person typing. Each XCTest key record costs a round trip of about 390 ms; dispatching the HID
// events returns at once, before the app has handled them. Key commands are not pressed here: once
// any XCTest key record with a modifier has run on a simulator boot, a HID Command-A no longer
// reaches selectAll: in apps launched afterwards (iPhone 17 simulator, iOS 27.0).
@interface RunnerSimulatorKeyboard : RunnerSimulatorHIDSender

// Resolves the IOKit HID entry points and the simulator's keyboard sender. Returns nil with
// `failure` set when either is missing; nothing has been sent then.
+ (nullable instancetype)prepareWithFailure:(NSString * _Nullable __autoreleasing * _Nonnull)failure
  NS_SWIFT_NAME(prepare(failure:));

// Presses Delete once. Returns nil once its key down and key up are dispatched, or the reason
// neither was: both events are built before the first one goes out.
- (NSString * _Nullable)pressDelete NS_SWIFT_NAME(pressDelete());

@end

#endif

NS_ASSUME_NONNULL_END
