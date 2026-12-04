#import "RunnerSimulatorKeyboard.h"

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "RunnerSimulatorContact.h"

@implementation RunnerSimulatorKeyboard {
  RunnerHIDFunctions _functions;
  CFTypeRef _client;
  uint64_t _sender;
}

+ (nullable instancetype)prepareWithFailure:(NSString * _Nullable __autoreleasing * _Nonnull)failure {
  *failure = nil;
  RunnerHIDFunctions functions = {0};
  NSString *hidError = RunnerResolveHIDFunctions(&functions);
  if (hidError != nil) {
    *failure = hidError;
    return nil;
  }
  CFTypeRef client = functions.createClient(kCFAllocatorDefault);
  if (client == NULL) {
    *failure = @"simulator HID dispatch is unavailable: no event system client";
    return nil;
  }
  uint64_t sender = 0;
  NSString *selection = nil;
  NSString *senderError = RunnerSelectKeyboardSender(&functions, client, &sender, &selection);
  if (senderError != nil) {
    CFRelease(client);
    *failure = senderError;
    return nil;
  }
  NSLog(@"AGENT_DEVICE_RUNNER_SIMULATOR_KEYBOARD %@", selection);
  RunnerSimulatorKeyboard *keyboard = [[self alloc] initWithFunctions:functions client:client sender:sender];
  CFRelease(client);
  return keyboard;
}

- (instancetype)initWithFunctions:(RunnerHIDFunctions)functions client:(CFTypeRef)client sender:(uint64_t)sender {
  if ((self = [super init])) {
    _functions = functions;
    _client = CFRetain(client);
    _sender = sender;
  }
  return self;
}

- (void)dealloc {
  CFRelease(_client);
}

- (NSString * _Nullable)pressDelete {
  return RunnerDispatchKeyEvents(
    &_functions, _client, _sender, RunnerDeleteKeyEvents, sizeof(RunnerDeleteKeyEvents) / sizeof(RunnerDeleteKeyEvents[0]));
}

@end

#endif
