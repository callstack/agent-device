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
  NSMutableDictionary *dispatched = [(__bridge NSDictionary *)event mutableCopy];
  dispatched[@"dispatchedTicks"] = @(mach_absolute_time());
  [RunnerTestingDispatched addObject:[dispatched copy]];
}

static RunnerHIDFunctions RunnerTestingRecordingFunctions(NSInteger failingFrame) {
  RunnerTestingFailingFrame = failingFrame;
  RunnerTestingCreatedFrames = 0;
  RunnerTestingDispatched = [NSMutableArray array];
  return (RunnerHIDFunctions){
    .createDigitizerEvent = RunnerTestingCreateHand,
    .createFingerEvent = RunnerTestingCreateFinger,
    .appendEvent = RunnerTestingAppend,
    .setIntegerValue = RunnerTestingSetInteger,
    .setFloatValue = RunnerTestingSetFloat,
    .setSenderID = RunnerTestingSetSender,
    .setTimeStamp = RunnerTestingSetTimeStamp,
    .dispatchEvent = RunnerTestingDispatch,
  };
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerEdgeContactDispatches(
  NSInteger failingFrame,
  NSString **failure,
  BOOL *touchDown
) {
  *touchDown = NO;
  RunnerHIDFunctions functions = RunnerTestingRecordingFunctions(failingFrame);
  NSArray *samples = @[
    @{ @"x": @0, @"y": @50, @"offsetMs": @0 },
    @{ @"x": @100, @"y": @50, @"offsetMs": @48 },
  ];
  NSString *result =
    RunnerDispatchMovingContact(&functions, (__bridge CFTypeRef)samples, 1, samples, CGSizeMake(100, 100), YES, touchDown);
  if (failure != NULL) *failure = result;
  return [RunnerTestingDispatched copy];
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerTapContactDispatches(
  NSInteger failingFrame,
  NSString **failure,
  BOOL *touchDown
) {
  *touchDown = NO;
  RunnerHIDFunctions functions = RunnerTestingRecordingFunctions(failingFrame);
  BOOL missedDeadline = NO;
  NSString *result = RunnerDispatchTapContact(
    &functions, (__bridge CFTypeRef)RunnerTestingDispatched, 1, CGPointMake(50, 50), CGSizeMake(100, 100), NO, 0,
    &missedDeadline, touchDown);
  if (failure != NULL) *failure = result;
  return [RunnerTestingDispatched copy];
}

// Runs one plain tap contact, then a second tap contact, and returns the second tap's dispatched
// events. `firstLiftTicks` is when the first tap's touch-up was dispatched, or 0 when the first tap
// did not dispatch both events. `deadlineMs`, when positive, sets the second tap's deadline that
// long after the first lift.
static NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerTestingSecondTapDispatches(
  BOOL continuesSeries,
  double deadlineMs,
  uint64_t *firstLiftTicks,
  BOOL *missedDeadline,
  BOOL *touchDown
) {
  BOOL firstTouchDown = NO;
  NSArray<NSDictionary<NSString *, NSNumber *> *> *first = RunnerTapContactDispatches(-1, NULL, &firstTouchDown);
  *firstLiftTicks = first.count == 2 ? [first.lastObject[@"dispatchedTicks"] unsignedLongLongValue] : 0;
  uint64_t deadlineTicks = deadlineMs > 0 ? *firstLiftTicks + RunnerTicksForMs(deadlineMs) : 0;
  *touchDown = NO;
  RunnerHIDFunctions functions = RunnerTestingRecordingFunctions(-1);
  RunnerDispatchTapContact(
    &functions, (__bridge CFTypeRef)RunnerTestingDispatched, 1, CGPointMake(50, 50), CGSizeMake(100, 100),
    continuesSeries, deadlineTicks,
    missedDeadline, touchDown);
  return [RunnerTestingDispatched copy];
}

double RunnerBackToBackTapContactGapMs(BOOL continuesSeries) {
  uint64_t firstLift = 0;
  BOOL missedDeadline = NO;
  BOOL touchDown = NO;
  NSArray *second = RunnerTestingSecondTapDispatches(continuesSeries, 0, &firstLift, &missedDeadline, &touchDown);
  if (firstLift == 0 || second.count != 2) return -1;
  uint64_t down = [second.firstObject[@"dispatchedTicks"] unsignedLongLongValue];
  return (double)(down - firstLift) / RunnerTicksForMs(1);
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerSeriesTapContactDispatchesBeforeDeadline(
  double deadlineMs,
  BOOL *missedDeadline,
  BOOL *touchDown
) {
  uint64_t firstLift = 0;
  return RunnerTestingSecondTapDispatches(YES, deadlineMs, &firstLift, missedDeadline, touchDown);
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

NSString *RunnerKeyboardSelection(
  NSArray<NSDictionary<NSString *, id> *> *services,
  uint64_t *sender,
  NSString **selection
) {
  RunnerHIDFunctions functions = {
    .copyServices = RunnerTestingCopyServices,
    .copyServiceProperty = RunnerTestingCopyServiceProperty,
    .getServiceRegistryID = RunnerTestingGetServiceRegistryID,
  };
  NSString *described = nil;
  NSString *failure = RunnerSelectKeyboardSender(&functions, (__bridge CFTypeRef)services, sender, &described);
  if (selection != NULL) *selection = described;
  return failure;
}

static NSInteger RunnerTestingCreatedKeyEvents;

static RunnerHIDEventRef RunnerTestingCreateKeyboard(
  CFAllocatorRef allocator, uint64_t timestamp, uint32_t usagePage, uint32_t usage, Boolean down, uint32_t options
) {
  if (RunnerTestingFailingFrame >= 0 && RunnerTestingCreatedKeyEvents++ >= RunnerTestingFailingFrame) return NULL;
  return CFBridgingRetain([@{ @"usage": @(usage), @"down": @(down) } mutableCopy]);
}

static void RunnerTestingSetKeySender(RunnerHIDEventRef event, uint64_t sender) {
  ((__bridge NSMutableDictionary *)event)[@"sender"] = @(sender);
}

NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerDeleteKeyDispatches(
  NSInteger failingEvent,
  NSString **failure
) {
  RunnerHIDFunctions functions = RunnerTestingRecordingFunctions(failingEvent);
  functions.createKeyboardEvent = RunnerTestingCreateKeyboard;
  functions.setSenderID = RunnerTestingSetKeySender;
  RunnerTestingCreatedKeyEvents = 0;
  NSString *result = RunnerDispatchKeyEvents(
    &functions, NULL, 42, RunnerDeleteKeyEvents, sizeof(RunnerDeleteKeyEvents) / sizeof(RunnerDeleteKeyEvents[0]));
  if (failure != NULL) *failure = result;
  return [RunnerTestingDispatched copy];
}

#endif
#endif
