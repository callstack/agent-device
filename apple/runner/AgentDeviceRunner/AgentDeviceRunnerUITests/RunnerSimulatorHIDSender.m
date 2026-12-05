#import "RunnerSimulatorHIDSender.h"

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "RunnerSimulatorContact.h"

@implementation RunnerSimulatorHIDSender {
  RunnerHIDFunctions _functions;
  CFTypeRef _client;
  uint64_t _sender;
}

- (nullable instancetype)initSelectingSender:(RunnerHIDSenderSelection)selectSender
                                     failure:(NSString * _Nullable __autoreleasing * _Nonnull)failure {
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
  NSString *senderError = selectSender(&functions, client, &sender);
  if (senderError != nil) {
    CFRelease(client);
    *failure = senderError;
    return nil;
  }
  if ((self = [super init])) {
    _functions = functions;
    _client = client;
    _sender = sender;
  } else {
    CFRelease(client);
  }
  return self;
}

- (void)dealloc {
  if (_client != NULL) {
    CFRelease(_client);
  }
}

- (const RunnerHIDFunctions *)functions {
  return &_functions;
}

- (CFTypeRef)client {
  return _client;
}

- (uint64_t)sender {
  return _sender;
}

@end

#endif
