#if defined(AGENT_DEVICE_RUNNER_UNIT_TESTS)
#import "RunnerEdgeContactTesting.h"

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "RunnerSimulatorContact.h"

static NSInteger RunnerTestingFailingFrame;
static NSInteger RunnerTestingCreatedFrames;
static NSMutableArray<NSDictionary<NSString *, NSNumber *> *> *RunnerTestingDispatched;

static RunnerHIDEventRef RunnerTestingCreateHand(
  CFAllocatorRef allocator, uint64_t timestamp, uint32_t transducer, uint32_t index, uint32_t identity,
  uint32_t mask, uint32_t buttons, double x, double y, double z, double tip, double barrel,
  Boolean range, Boolean touch, uint32_t options
) {
  NSInteger frame = RunnerTestingCreatedFrames++;
  if (RunnerTestingFailingFrame >= 0 && frame >= RunnerTestingFailingFrame) return NULL;
  NSMutableDictionary *event = [@{ @"mask": @(mask), @"touching": @(touch), @"restamped": @NO } mutableCopy];
  return CFBridgingRetain(event);
}

static RunnerHIDEventRef RunnerTestingCreateFinger(
  CFAllocatorRef allocator, uint64_t timestamp, uint32_t index, uint32_t identity, uint32_t mask,
  double x, double y, double z, double tip, double twist, Boolean range, Boolean touch, uint32_t options
) {
  return CFBridgingRetain([NSMutableDictionary dictionary]);
}

static void RunnerTestingAppend(RunnerHIDEventRef parent, RunnerHIDEventRef child, uint32_t options) {}
static void RunnerTestingSetInteger(RunnerHIDEventRef event, uint32_t field, long value) {}
static void RunnerTestingSetFloat(RunnerHIDEventRef event, uint32_t field, double value) {}
static void RunnerTestingSetSender(RunnerHIDEventRef event, uint64_t sender) {}

static void RunnerTestingSetTimeStamp(RunnerHIDEventRef event, uint64_t timestamp) {
  ((__bridge NSMutableDictionary *)event)[@"restamped"] = @YES;
}

static void RunnerTestingDispatch(CFTypeRef client, RunnerHIDEventRef event) {
  [RunnerTestingDispatched addObject:[(__bridge NSDictionary *)event copy]];
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerEdgeContactDispatches(
  NSInteger failingFrame,
  NSString **failure,
  BOOL *touchDown
) {
  *touchDown = NO;
  RunnerTestingFailingFrame = failingFrame;
  RunnerTestingCreatedFrames = 0;
  RunnerTestingDispatched = [NSMutableArray array];
  RunnerHIDFunctions functions = {
    .createDigitizerEvent = RunnerTestingCreateHand,
    .createFingerEvent = RunnerTestingCreateFinger,
    .appendEvent = RunnerTestingAppend,
    .setIntegerValue = RunnerTestingSetInteger,
    .setFloatValue = RunnerTestingSetFloat,
    .setSenderID = RunnerTestingSetSender,
    .setTimeStamp = RunnerTestingSetTimeStamp,
    .dispatchEvent = RunnerTestingDispatch,
  };
  NSArray *samples = @[
    @{ @"x": @0, @"y": @50, @"offsetMs": @0 },
    @{ @"x": @100, @"y": @50, @"offsetMs": @48 },
  ];
  NSString *result =
    RunnerDispatchEdgeContact(&functions, (__bridge CFTypeRef)samples, 1, samples, CGSizeMake(100, 100), touchDown);
  if (failure != NULL) *failure = result;
  return [RunnerTestingDispatched copy];
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerTapContactDispatches(
  NSInteger failingFrame,
  NSString **failure,
  BOOL *touchDown
) {
  *touchDown = NO;
  RunnerTestingFailingFrame = failingFrame;
  RunnerTestingCreatedFrames = 0;
  RunnerTestingDispatched = [NSMutableArray array];
  RunnerHIDFunctions functions = {
    .createDigitizerEvent = RunnerTestingCreateHand,
    .createFingerEvent = RunnerTestingCreateFinger,
    .appendEvent = RunnerTestingAppend,
    .setIntegerValue = RunnerTestingSetInteger,
    .setFloatValue = RunnerTestingSetFloat,
    .setSenderID = RunnerTestingSetSender,
    .setTimeStamp = RunnerTestingSetTimeStamp,
    .dispatchEvent = RunnerTestingDispatch,
  };
  NSString *result = RunnerDispatchTapContact(
    &functions, (__bridge CFTypeRef)RunnerTestingDispatched, 1, CGPointMake(50, 50), CGSizeMake(100, 100), 1, touchDown);
  if (failure != NULL) *failure = result;
  return [RunnerTestingDispatched copy];
}

static CFArrayRef RunnerTestingCopyServices(CFTypeRef client) {
  return CFBridgingRetain([(__bridge NSArray *)client copy]);
}

static CFTypeRef RunnerTestingCopyServiceProperty(CFTypeRef service, CFStringRef key) {
  id value = ((__bridge NSDictionary *)service)[(__bridge NSString *)key];
  return value == nil ? NULL : CFBridgingRetain(value);
}

static CFTypeRef RunnerTestingGetServiceRegistryID(CFTypeRef service) {
  return (__bridge CFTypeRef)((__bridge NSDictionary *)service)[@"registryID"];
}

NSString *RunnerTouchscreenSelection(
  NSArray<NSDictionary<NSString *, id> *> *services,
  NSString *displayUUID,
  uint64_t *sender,
  NSString **selection
) {
  RunnerHIDFunctions functions = {
    .copyServices = RunnerTestingCopyServices,
    .copyServiceProperty = RunnerTestingCopyServiceProperty,
    .getServiceRegistryID = RunnerTestingGetServiceRegistryID,
  };
  NSString *described = nil;
  NSString *failure = RunnerSelectTouchscreenSender(&functions, (__bridge CFTypeRef)services, displayUUID, 1, sender, &described);
  if (selection != NULL) *selection = described;
  return failure;
}

#endif
#endif
