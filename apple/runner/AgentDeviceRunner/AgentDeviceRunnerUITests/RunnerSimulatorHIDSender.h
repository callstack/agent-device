#import <Foundation/Foundation.h>
#import <TargetConditionals.h>

NS_ASSUME_NONNULL_BEGIN

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

// The simulator's HID event system client and the one HID service sender that a subclass
// dispatches its events from. Subclasses choose the service; RunnerSimulatorContact.h declares
// the initializer and accessors they use.
@interface RunnerSimulatorHIDSender : NSObject

- (instancetype)init NS_UNAVAILABLE;

@end

#endif

NS_ASSUME_NONNULL_END
