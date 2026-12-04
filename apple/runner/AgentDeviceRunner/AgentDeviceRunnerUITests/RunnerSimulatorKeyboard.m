#import "RunnerSimulatorKeyboard.h"

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "RunnerSimulatorContact.h"

@implementation RunnerSimulatorKeyboard

+ (nullable instancetype)prepareWithFailure:(NSString * _Nullable __autoreleasing * _Nonnull)failure {
  return [[self alloc] initSelectingSender:^NSString * _Nullable(
    const RunnerHIDFunctions *functions, CFTypeRef client, uint64_t *sender) {
    if (functions->createKeyboardEvent == NULL) {
      return @"simulator HID dispatch is unavailable: IOHIDEventCreateKeyboardEvent is missing";
    }
    NSString *selection = nil;
    NSString *senderError = RunnerSelectKeyboardSender(functions, client, sender, &selection);
    if (senderError == nil) {
      NSLog(@"AGENT_DEVICE_RUNNER_SIMULATOR_KEYBOARD %@", selection);
    }
    return senderError;
  } failure:failure];
}

- (NSString * _Nullable)pressDelete {
  return RunnerDispatchKeyEvents(
    self.functions, self.client, self.sender, RunnerDeleteKeyEvents,
    sizeof(RunnerDeleteKeyEvents) / sizeof(RunnerDeleteKeyEvents[0]));
}

@end

#endif
