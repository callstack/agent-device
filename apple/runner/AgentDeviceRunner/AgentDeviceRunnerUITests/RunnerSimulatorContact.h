#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <TargetConditionals.h>
#import <mach/mach_time.h>
#import <dlfcn.h>
#import "RunnerSimulatorHIDSender.h"

// Simulator HID dispatch from inside the simulator: one touchscreen contact (a tap or an edge swipe),
// from its reserved terminal event to touch-up, and keyboard key presses. Every declaration here has
// internal linkage, so the runner exports none of it; RunnerSimulatorHIDSender.m,
// RunnerSimulatorTouch.m, RunnerSimulatorKeyboard.m, and their unit tests each compile their own copy.

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

NS_ASSUME_NONNULL_BEGIN

typedef CFTypeRef RunnerHIDEventRef;
typedef RunnerHIDEventRef _Nullable (*RunnerCreateDigitizerEvent)(
  CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, double, double,
  double, double, double, Boolean, Boolean, uint32_t);
typedef RunnerHIDEventRef _Nullable (*RunnerCreateDigitizerFingerEvent)(
  CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double,
  Boolean, Boolean, uint32_t);
typedef void (*RunnerAppendEvent)(RunnerHIDEventRef, RunnerHIDEventRef, uint32_t);
typedef void (*RunnerSetIntegerValue)(RunnerHIDEventRef, uint32_t, long);
typedef void (*RunnerSetFloatValue)(RunnerHIDEventRef, uint32_t, double);
typedef void (*RunnerSetSenderID)(RunnerHIDEventRef, uint64_t);
typedef void (*RunnerSetTimeStamp)(RunnerHIDEventRef, uint64_t);
typedef CFTypeRef _Nullable (*RunnerCreateEventSystemClient)(CFAllocatorRef);
typedef CFArrayRef _Nullable (*RunnerCopyServices)(CFTypeRef);
typedef CFTypeRef _Nullable (*RunnerCopyServiceProperty)(CFTypeRef, CFStringRef);
typedef CFTypeRef _Nullable (*RunnerGetServiceRegistryID)(CFTypeRef);
typedef void (*RunnerDispatchEvent)(CFTypeRef, RunnerHIDEventRef);
typedef RunnerHIDEventRef _Nullable (*RunnerCreateKeyboardEvent)(
  CFAllocatorRef, uint64_t, uint32_t, uint32_t, Boolean, uint32_t);

// The IOKit HID entry points simulator touches and key presses use, resolved at run time.
typedef struct {
  RunnerCreateDigitizerEvent createDigitizerEvent;
  RunnerCreateDigitizerFingerEvent createFingerEvent;
  RunnerAppendEvent appendEvent;
  RunnerSetIntegerValue setIntegerValue;
  RunnerSetFloatValue setFloatValue;
  RunnerSetSenderID setSenderID;
  RunnerSetTimeStamp setTimeStamp;
  RunnerCreateEventSystemClient createClient;
  RunnerCopyServices copyServices;
  RunnerCopyServiceProperty copyServiceProperty;
  RunnerGetServiceRegistryID getServiceRegistryID;
  RunnerDispatchEvent dispatchEvent;
  // Only key presses need it, so a runtime without it still dispatches touches.
  RunnerCreateKeyboardEvent _Nullable createKeyboardEvent;
} RunnerHIDFunctions;

static inline NSString * _Nullable RunnerResolveHIDFunctions(RunnerHIDFunctions *functions) {
  // Loaded once, so repeated preparations take no further reference on IOKit.
  static void *iokit;
  static dispatch_once_t loadOnce;
  dispatch_once(&loadOnce, ^{
    iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
  });
  if (iokit == NULL) {
    return @"simulator HID dispatch is unavailable: IOKit could not be loaded";
  }
  struct { void **slot; const char *name; } symbols[] = {
    { (void **)&functions->createDigitizerEvent, "IOHIDEventCreateDigitizerEvent" },
    { (void **)&functions->createFingerEvent, "IOHIDEventCreateDigitizerFingerEvent" },
    { (void **)&functions->appendEvent, "IOHIDEventAppendEvent" },
    { (void **)&functions->setIntegerValue, "IOHIDEventSetIntegerValue" },
    { (void **)&functions->setFloatValue, "IOHIDEventSetFloatValue" },
    { (void **)&functions->setSenderID, "IOHIDEventSetSenderID" },
    { (void **)&functions->setTimeStamp, "IOHIDEventSetTimeStamp" },
    { (void **)&functions->createClient, "IOHIDEventSystemClientCreate" },
    { (void **)&functions->copyServices, "IOHIDEventSystemClientCopyServices" },
    { (void **)&functions->copyServiceProperty, "IOHIDServiceClientCopyProperty" },
    { (void **)&functions->getServiceRegistryID, "IOHIDServiceClientGetRegistryID" },
    { (void **)&functions->dispatchEvent, "IOHIDEventSystemClientDispatchEvent" },
  };
  for (size_t index = 0; index < sizeof(symbols) / sizeof(symbols[0]); index++) {
    *symbols[index].slot = dlsym(iokit, symbols[index].name);
    if (*symbols[index].slot == NULL) {
      return [NSString stringWithFormat:@"simulator HID dispatch is unavailable: %s is missing",
                                        symbols[index].name];
    }
  }
  functions->createKeyboardEvent = dlsym(iokit, "IOHIDEventCreateKeyboardEvent");
  return nil;
}

// IOHIDDigitizerEventMask bits (IOHIDFamily IOHIDEventTypes.h). A real edge swipe on a simulator
// carries Range/Touch/Position plus SwipeLocked and the swipe direction on every frame.
static const uint32_t RunnerDigitizerRange = 1u << 0;
static const uint32_t RunnerDigitizerTouch = 1u << 1;
static const uint32_t RunnerDigitizerPosition = 1u << 2;
static const uint32_t RunnerDigitizerCancel = 1u << 7;
static const uint32_t RunnerDigitizerSwipeLocked = 1u << 18;
static const uint32_t RunnerDigitizerSwipeUp = 1u << 24;
static const uint32_t RunnerDigitizerSwipeDown = 1u << 25;
static const uint32_t RunnerDigitizerSwipeLeft = 1u << 26;
static const uint32_t RunnerDigitizerSwipeRight = 1u << 27;

// IOHIDEventField values of the digitizer event type (11).
static const uint32_t RunnerDigitizerFieldMajorRadius = (11u << 16) | 20u;
static const uint32_t RunnerDigitizerFieldMinorRadius = (11u << 16) | 21u;
static const uint32_t RunnerDigitizerFieldIsDisplayIntegrated = (11u << 16) | 25u;

static const uint32_t RunnerTransducerHand = 3;
static const uint32_t RunnerFingerIdentity = 2;
static const double RunnerFingerRadius = 0.04;
static const double RunnerFingerPressure = 0.5;
static const double RunnerFrameIntervalMs = 16.0;

// One retained hand event with its finger, or NULL when either could not be created.
static inline RunnerHIDEventRef _Nullable RunnerCreateFrame(
  const RunnerHIDFunctions *functions,
  uint64_t sender,
  CGPoint normalized,
  uint32_t mask,
  Boolean touching
) {
  uint64_t timestamp = mach_absolute_time();
  RunnerHIDEventRef hand = functions->createDigitizerEvent(
    kCFAllocatorDefault, timestamp, RunnerTransducerHand, 0, 0, mask, 0,
    normalized.x, normalized.y, 0, 0, 0, touching, touching, 0);
  RunnerHIDEventRef finger = functions->createFingerEvent(
    kCFAllocatorDefault, timestamp, 1, RunnerFingerIdentity, mask, normalized.x, normalized.y, 0,
    touching ? RunnerFingerPressure : 0, 0, touching, touching, 0);
  if (hand == NULL || finger == NULL) {
    if (hand != NULL) CFRelease(hand);
    if (finger != NULL) CFRelease(finger);
    return NULL;
  }
  functions->setIntegerValue(hand, RunnerDigitizerFieldIsDisplayIntegrated, 1);
  functions->setFloatValue(finger, RunnerDigitizerFieldMajorRadius, RunnerFingerRadius);
  functions->setFloatValue(finger, RunnerDigitizerFieldMinorRadius, RunnerFingerRadius);
  functions->appendEvent(hand, finger, 0);
  CFRelease(finger);
  functions->setSenderID(hand, sender);
  return hand;
}

static inline void RunnerDispatchAndRelease(const RunnerHIDFunctions *functions, CFTypeRef client, RunnerHIDEventRef event) {
  functions->dispatchEvent(client, event);
  CFRelease(event);
}

static inline CGPoint RunnerSamplePoint(NSDictionary<NSString *, NSNumber *> *sample, CGSize screenSize) {
  return CGPointMake(sample[@"x"].doubleValue / screenSize.width, sample[@"y"].doubleValue / screenSize.height);
}

// The swipe direction the system reports for a contact moving from `start` to `end`, in the
// display's native axes, where y grows downward.
static inline uint32_t RunnerSwipeDirection(CGPoint start, CGPoint end) {
  double dx = end.x - start.x;
  double dy = end.y - start.y;
  if (fabs(dx) >= fabs(dy)) return dx >= 0 ? RunnerDigitizerSwipeRight : RunnerDigitizerSwipeLeft;
  return dy >= 0 ? RunnerDigitizerSwipeDown : RunnerDigitizerSwipeUp;
}

// The contact position at `offsetMs`, interpolated between the planned samples.
static inline CGPoint RunnerPointAtOffset(
  NSArray<NSDictionary<NSString *, NSNumber *> *> *samples,
  double offsetMs,
  CGSize screenSize
) {
  for (NSUInteger index = 1; index < samples.count; index++) {
    NSDictionary<NSString *, NSNumber *> *end = samples[index];
    if (offsetMs > end[@"offsetMs"].doubleValue) continue;
    NSDictionary<NSString *, NSNumber *> *start = samples[index - 1];
    double startOffset = start[@"offsetMs"].doubleValue;
    double span = end[@"offsetMs"].doubleValue - startOffset;
    double progress = span > 0 ? (offsetMs - startOffset) / span : 1;
    CGPoint from = RunnerSamplePoint(start, screenSize);
    CGPoint to = RunnerSamplePoint(end, screenSize);
    return CGPointMake(from.x + (to.x - from.x) * progress, from.y + (to.y - from.y) * progress);
  }
  return RunnerSamplePoint(samples.lastObject, screenSize);
}

// The contact position at `offsetMs` when it eases in quadratically along the planned path.
static inline CGPoint RunnerEasedPoint(
  NSArray<NSDictionary<NSString *, NSNumber *> *> *samples,
  double offsetMs,
  double durationMs,
  CGSize screenSize
) {
  double progress = durationMs > 0 ? offsetMs / durationMs : 1;
  return RunnerPointAtOffset(samples, durationMs * progress * progress, screenSize);
}

static inline uint64_t RunnerTicksForMs(double ms) {
  static mach_timebase_info_data_t timebase;
  if (timebase.denom == 0) mach_timebase_info(&timebase);
  uint64_t nanoseconds = (uint64_t)(ms * NSEC_PER_MSEC);
  return nanoseconds * timebase.denom / timebase.numer;
}

static inline void RunnerWaitUntil(uint64_t startTicks, double offsetMs) {
  mach_wait_until(startTicks + RunnerTicksForMs(offsetMs));
}

// Owns one contact from touch-down to its terminal event. The cancel event is built before
// touch-down; after touch-down, every exit dispatches either the touch-up or that cancel event.
// Returns nil on success, or the reason the contact did not complete. `touchDown` turns true once
// the touch-down is dispatched, so a caller can tell a contact that never began from one that ended.
static inline NSString * _Nullable RunnerDispatchMovingContact(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  uint64_t sender,
  NSArray<NSDictionary<NSString *, NSNumber *> *> *samples,
  CGSize screenSize,
  BOOL edge,
  BOOL *touchDown
) {
  *touchDown = NO;
  if (samples.count < 2 || screenSize.width <= 0 || screenSize.height <= 0) {
    return edge ? @"an edge touch needs at least two samples and a measured screen"
                : @"a scroll needs at least two samples and a measured screen";
  }
  double durationMs = samples.lastObject[@"offsetMs"].doubleValue;
  CGPoint start = RunnerPointAtOffset(samples, 0, screenSize);
  uint32_t swipe = edge ? RunnerDigitizerSwipeLocked |
    RunnerSwipeDirection(start, RunnerPointAtOffset(samples, durationMs, screenSize)) : 0;
  // The terminal event exists before touch-down, so a contact that goes down always ends.
  RunnerHIDEventRef cancel = RunnerCreateFrame(
    functions, sender, start, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerCancel | swipe, false);
  if (cancel == NULL) return @"simulator HID dispatch could not create the touch-cancel event";
  RunnerHIDEventRef down = RunnerCreateFrame(
    functions, sender, start, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerPosition | swipe, true);
  if (down == NULL) {
    CFRelease(cancel);
    return @"simulator HID dispatch could not create the touch-down event";
  }
  uint64_t startTicks = mach_absolute_time();
  RunnerDispatchAndRelease(functions, client, down);
  *touchDown = YES;
  NSString *failure = nil;
  for (double offsetMs = RunnerFrameIntervalMs; offsetMs < durationMs + RunnerFrameIntervalMs;
       offsetMs += RunnerFrameIntervalMs) {
    double frameOffset = MIN(offsetMs, durationMs);
    RunnerWaitUntil(startTicks, frameOffset);
    // The edge recognizer fails when the first move leaves the edge region in one frame, as a fast
    // finger does on a wide panel, so the contact eases in like a real swipe.
    RunnerHIDEventRef move = RunnerCreateFrame(
      functions, sender, edge ? RunnerEasedPoint(samples, frameOffset, durationMs, screenSize)
                              : RunnerPointAtOffset(samples, frameOffset, screenSize),
      RunnerDigitizerPosition | swipe, true);
    if (move == NULL) {
      failure = @"simulator HID dispatch could not create a touch-move event; the contact was cancelled";
      break;
    }
    RunnerDispatchAndRelease(functions, client, move);
  }
  if (failure == nil) {
    RunnerWaitUntil(startTicks, edge ? durationMs + RunnerFrameIntervalMs : durationMs);
    RunnerHIDEventRef lift = RunnerCreateFrame(
      functions, sender, RunnerPointAtOffset(samples, durationMs, screenSize),
      RunnerDigitizerRange | RunnerDigitizerTouch | swipe, false);
    if (lift != NULL) {
      RunnerDispatchAndRelease(functions, client, lift);
      CFRelease(cancel);
      return nil;
    }
    failure = @"simulator HID dispatch could not create the touch-up event; the contact was cancelled";
  }
  functions->setTimeStamp(cancel, mach_absolute_time());
  RunnerDispatchAndRelease(functions, client, cancel);
  return failure;
}

static inline NSString * _Nullable RunnerDispatchEdgeContact(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  uint64_t sender,
  NSArray<NSDictionary<NSString *, NSNumber *> *> *samples,
  CGSize screenSize,
  BOOL *touchDown
) {
  return RunnerDispatchMovingContact(functions, client, sender, samples, screenSize, YES, touchDown);
}

// The tap hold, the same as the XCTest tap record's lift offset, so a tap stays a tap for
// long-press recognizers.
static const double RunnerTapHoldMs = 50;

// The least time from one tap of a press series lifting to the series' next touch-down. A
// touch-down a few milliseconds after the previous lift reaches the app together with that lift,
// and the app drops it: back-to-back taps delivered every second one (#5474).
static const double RunnerSeriesTapGapMs = 50;

// When the last tap contact of this translation unit dispatched its terminal event, in mach
// ticks, or 0 before the first one. Contacts dispatch from the main thread only.
static inline uint64_t *RunnerLastTapEndTicks(void) {
  static uint64_t ticks;
  return &ticks;
}

// Owns one stationary contact at `point` (native portrait points) from touch-down to its terminal
// event, held for `RunnerTapHoldMs`. It carries no edge or swipe mask, so UIKit sees a plain finger. The
// cancel event is built before touch-down, as for an edge contact. A contact that `continuesSeries`
// goes down no sooner than `RunnerSeriesTapGapMs` after the previous tap lifted; any other goes down
// at once. `deadlineTicks`, when not 0, is the latest mach time the contact may go down: a contact
// that would go down later sends nothing and sets `missedDeadline`.
static inline NSString * _Nullable RunnerDispatchTapContact(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  uint64_t sender,
  CGPoint point,
  CGSize screenSize,
  BOOL continuesSeries,
  uint64_t deadlineTicks,
  BOOL *missedDeadline,
  BOOL *touchDown
) {
  *missedDeadline = NO;
  uint64_t lastEnd = *RunnerLastTapEndTicks();
  uint64_t earliestDown = continuesSeries && lastEnd != 0 ? lastEnd + RunnerTicksForMs(RunnerSeriesTapGapMs) : 0;
  if (deadlineTicks != 0 && MAX(earliestDown, mach_absolute_time()) > deadlineTicks) {
    *missedDeadline = YES;
    return @"the tap would go down after its activation deadline";
  }
  CGPoint normalized = CGPointMake(point.x / screenSize.width, point.y / screenSize.height);
  RunnerHIDEventRef cancel = RunnerCreateFrame(
    functions, sender, normalized, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerCancel, false);
  if (cancel == NULL) return @"simulator HID dispatch could not create the touch-cancel event";
  if (earliestDown != 0) mach_wait_until(earliestDown);
  RunnerHIDEventRef down = RunnerCreateFrame(
    functions, sender, normalized, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerPosition, true);
  if (down == NULL) {
    CFRelease(cancel);
    return @"simulator HID dispatch could not create the touch-down event";
  }
  if (deadlineTicks != 0 && mach_absolute_time() > deadlineTicks) {
    CFRelease(down);
    CFRelease(cancel);
    *missedDeadline = YES;
    return @"the tap would go down after its activation deadline";
  }
  uint64_t startTicks = mach_absolute_time();
  RunnerDispatchAndRelease(functions, client, down);
  *touchDown = YES;
  RunnerWaitUntil(startTicks, RunnerTapHoldMs);
  RunnerHIDEventRef lift = RunnerCreateFrame(
    functions, sender, normalized, RunnerDigitizerRange | RunnerDigitizerTouch, false);
  if (lift != NULL) {
    RunnerDispatchAndRelease(functions, client, lift);
    *RunnerLastTapEndTicks() = mach_absolute_time();
    CFRelease(cancel);
    return nil;
  }
  functions->setTimeStamp(cancel, mach_absolute_time());
  RunnerDispatchAndRelease(functions, client, cancel);
  *RunnerLastTapEndTicks() = mach_absolute_time();
  return @"simulator HID dispatch could not create the touch-up event; the contact was cancelled";
}

// The simulator touchscreen HID service: digitizer usage page, touch screen usage.
static const long RunnerDigitizerUsagePage = 13;
static const long RunnerTouchScreenUsage = 4;
// The simulator keyboard HID service: generic desktop usage page, keyboard usage.
static const long RunnerGenericDesktopUsagePage = 1;
static const long RunnerKeyboardUsage = 6;

static inline long RunnerServiceIntegerProperty(
  const RunnerHIDFunctions *functions,
  CFTypeRef service,
  CFStringRef key
) {
  CFTypeRef value = functions->copyServiceProperty(service, key);
  long result = -1;
  if (value != NULL && CFGetTypeID(value) == CFNumberGetTypeID()) {
    CFNumberGetValue((CFNumberRef)value, kCFNumberLongType, &result);
  }
  if (value != NULL) CFRelease(value);
  return result;
}

static inline NSString * _Nullable RunnerServiceStringProperty(
  const RunnerHIDFunctions *functions,
  CFTypeRef service,
  CFStringRef key
) {
  CFTypeRef value = functions->copyServiceProperty(service, key);
  NSString *result = nil;
  if (value != NULL && CFGetTypeID(value) == CFStringGetTypeID()) {
    result = [(__bridge NSString *)value copy];
  }
  if (value != NULL) CFRelease(value);
  return result;
}

// How a service property reads: absent, present with a type other than the one asked for, or present.
typedef NS_ENUM(NSInteger, RunnerServicePropertyRead) {
  RunnerServicePropertyMissing,
  RunnerServicePropertyUnexpectedType,
  RunnerServicePropertyPresent,
};

static inline RunnerServicePropertyRead RunnerReadServiceStringProperty(
  const RunnerHIDFunctions *functions,
  CFTypeRef service,
  CFStringRef key,
  NSString * _Nullable __autoreleasing * _Nonnull value
) {
  *value = nil;
  CFTypeRef property = functions->copyServiceProperty(service, key);
  if (property == NULL) return RunnerServicePropertyMissing;
  RunnerServicePropertyRead read = RunnerServicePropertyUnexpectedType;
  if (CFGetTypeID(property) == CFStringGetTypeID()) {
    *value = [(__bridge NSString *)property copy];
    read = RunnerServicePropertyPresent;
  }
  CFRelease(property);
  return read;
}

// One service property as the selection log shows it: its value, `<missing>`, or `<other type>`.
static inline NSString *RunnerDescribeServiceProperty(
  const RunnerHIDFunctions *functions,
  CFTypeRef service,
  CFStringRef key
) {
  CFTypeRef property = functions->copyServiceProperty(service, key);
  if (property == NULL) return @"<missing>";
  CFTypeID type = CFGetTypeID(property);
  NSString *description = (type == CFStringGetTypeID() || type == CFNumberGetTypeID() || type == CFBooleanGetTypeID())
    ? [(__bridge id)property description]
    : @"<other type>";
  CFRelease(property);
  return description;
}

static inline NSString *RunnerDescribeHIDService(
  const RunnerHIDFunctions *functions,
  CFTypeRef service,
  uint64_t registryID
) {
  return [NSString stringWithFormat:@"registryID=%llu Transport=%@ Product=%@ Built-In=%@ displayUUID=%@",
    registryID,
    RunnerDescribeServiceProperty(functions, service, CFSTR("Transport")),
    RunnerDescribeServiceProperty(functions, service, CFSTR("Product")),
    RunnerDescribeServiceProperty(functions, service, CFSTR("Built-In")),
    RunnerDescribeServiceProperty(functions, service, CFSTR("displayUUID"))];
}

// Selects the HID service a simulator event names as its sender. A candidate is a `kind` service
// (`usagePage`, `usage`) whose displayUUID equals `displayUUID`, nil for a service on no display,
// with a readable registry ID. A simulator client names its service's Transport `CoreDevice`, one
// service per attached client; the oldest, created at boot, is always present and wins. Some
// simulator hosts name no Transport at all; without a CoreDevice candidate, the sole candidate
// without a Transport is used. Several such candidates are ambiguous, and a Transport of another
// value or type is not a known simulator service, so both refuse rather than pick a sender. `scope`
// names where the services were looked for in a refusal, and `selection` describes the chosen
// service for the runner log.
static inline NSString * _Nullable RunnerSelectHIDServiceSender(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  long usagePage,
  long usage,
  NSString *kind,
  NSString *scope,
  NSString * _Nullable displayUUID,
  uint64_t *sender,
  NSString * _Nullable __autoreleasing * _Nonnull selection
) {
  *selection = nil;
  NSUInteger services = 0;
  NSUInteger onDisplay = 0;
  NSUInteger coreDevice = 0;
  NSUInteger transportMissing = 0;
  NSUInteger transportOtherType = 0;
  NSUInteger transportOtherValue = 0;
  uint64_t oldestCoreDevice = 0;
  uint64_t missingCandidate = 0;
  NSString *oldestCoreDeviceDescription = nil;
  NSString *missingDescription = nil;
  CFArrayRef serviceList = functions->copyServices(client);
  for (CFIndex index = 0; serviceList != NULL && index < CFArrayGetCount(serviceList); index++) {
    CFTypeRef service = CFArrayGetValueAtIndex(serviceList, index);
    if (RunnerServiceIntegerProperty(functions, service, CFSTR("PrimaryUsagePage")) != usagePage ||
        RunnerServiceIntegerProperty(functions, service, CFSTR("PrimaryUsage")) != usage) {
      continue;
    }
    services += 1;
    NSString *serviceDisplayUUID = RunnerServiceStringProperty(functions, service, CFSTR("displayUUID"));
    if (serviceDisplayUUID != displayUUID && ![serviceDisplayUUID isEqualToString:displayUUID]) continue;
    onDisplay += 1;
    CFTypeRef registryID = functions->getServiceRegistryID(service);
    uint64_t candidate = 0;
    if (registryID == NULL || CFGetTypeID(registryID) != CFNumberGetTypeID() ||
        !CFNumberGetValue((CFNumberRef)registryID, kCFNumberSInt64Type, &candidate)) {
      continue;
    }
    NSString *transport = nil;
    switch (RunnerReadServiceStringProperty(functions, service, CFSTR("Transport"), &transport)) {
      case RunnerServicePropertyPresent:
        if (![transport isEqualToString:@"CoreDevice"]) {
          transportOtherValue += 1;
        } else if (coreDevice++ == 0 || candidate < oldestCoreDevice) {
          oldestCoreDevice = candidate;
          oldestCoreDeviceDescription = RunnerDescribeHIDService(functions, service, candidate);
        }
        break;
      case RunnerServicePropertyMissing:
        transportMissing += 1;
        missingCandidate = candidate;
        missingDescription = RunnerDescribeHIDService(functions, service, candidate);
        break;
      case RunnerServicePropertyUnexpectedType:
        transportOtherType += 1;
        break;
    }
  }
  if (serviceList != NULL) CFRelease(serviceList);
  if (coreDevice > 0) {
    *sender = oldestCoreDevice;
    *selection = oldestCoreDeviceDescription;
    return nil;
  }
  if (transportOtherType + transportOtherValue > 0) {
    return [NSString stringWithFormat:
      @"%@ has %@ HID services with an unrecognized Transport (other type: %lu, other value: %lu) "
      @"and none with a CoreDevice transport, so no sender can be trusted",
      scope, kind, (unsigned long)transportOtherType, (unsigned long)transportOtherValue];
  }
  if (transportMissing == 1) {
    *sender = missingCandidate;
    *selection = missingDescription;
    return nil;
  }
  if (transportMissing > 1) {
    return [NSString stringWithFormat:
      @"%@ has %lu %@ HID services without a Transport, so none can be chosen",
      scope, (unsigned long)transportMissing, kind];
  }
  return [NSString stringWithFormat:
    @"%@ has no usable %@ HID service: %lu %@ service%@, %lu with a matching display, 0 with a "
    @"readable registry ID",
    scope, kind, (unsigned long)services, kind, services == 1 ? @"" : @"s", (unsigned long)onDisplay];
}

// Touches reach the app only with its display's touchscreen service as their sender.
static inline NSString * _Nullable RunnerSelectTouchscreenSender(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  NSString * _Nullable displayUUID,
  NSUInteger displayID,
  uint64_t *sender,
  NSString * _Nullable __autoreleasing * _Nonnull selection
) {
  return RunnerSelectHIDServiceSender(
    functions, client, RunnerDigitizerUsagePage, RunnerTouchScreenUsage, @"touchscreen",
    [NSString stringWithFormat:@"display %lu", (unsigned long)displayID], displayUUID, sender, selection);
}

// Key presses name the simulator's keyboard service, which is on no display, as their sender.
static inline NSString * _Nullable RunnerSelectKeyboardSender(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  uint64_t *sender,
  NSString * _Nullable __autoreleasing * _Nonnull selection
) {
  return RunnerSelectHIDServiceSender(
    functions, client, RunnerGenericDesktopUsagePage, RunnerKeyboardUsage, @"keyboard", @"the simulator",
    nil, sender, selection);
}

// HID keyboard usages (usage page 7, IOHIDUsageTables.h).
static const uint32_t RunnerKeyboardUsagePage = 7;
static const uint32_t RunnerKeyboardUsageDeleteBackspace = 0x2A;

// One key event of a key press sequence: `usage` goes down or up.
typedef struct {
  uint32_t usage;
  Boolean down;
} RunnerKeyEvent;

// One press of Delete (backspace): deletes the selection, or the character before the caret.
static const RunnerKeyEvent RunnerDeleteKeyEvents[] = {
  { RunnerKeyboardUsageDeleteBackspace, true },
  { RunnerKeyboardUsageDeleteBackspace, false },
};

// Dispatches `events` in order from `sender`. Every event is built before the first is dispatched,
// so a creation failure returns its reason with nothing sent, and a sequence that starts ends with
// every key it pressed released. Returns nil once all of them are dispatched.
static inline NSString * _Nullable RunnerDispatchKeyEvents(
  const RunnerHIDFunctions *functions,
  CFTypeRef client,
  uint64_t sender,
  const RunnerKeyEvent *events,
  NSUInteger count
) {
  if (count == 0) return nil;
  RunnerHIDEventRef built[count];
  for (NSUInteger index = 0; index < count; index++) {
    built[index] = functions->createKeyboardEvent(
      kCFAllocatorDefault, mach_absolute_time(), RunnerKeyboardUsagePage, events[index].usage, events[index].down, 0);
    if (built[index] == NULL) {
      for (NSUInteger created = 0; created < index; created++) CFRelease(built[created]);
      return @"simulator HID dispatch could not create a keyboard event; no key was sent";
    }
    functions->setSenderID(built[index], sender);
  }
  for (NSUInteger index = 0; index < count; index++) {
    functions->setTimeStamp(built[index], mach_absolute_time());
    RunnerDispatchAndRelease(functions, client, built[index]);
  }
  return nil;
}

// Chooses the HID service sender for `client`, or returns why none can be trusted.
typedef NSString * _Nullable (^RunnerHIDSenderSelection)(
  const RunnerHIDFunctions *functions, CFTypeRef client, uint64_t *sender);

@interface RunnerSimulatorHIDSender ()

// Resolves the IOKit HID entry points, creates the event system client, and keeps the sender that
// `selectSender` chooses. Returns nil with `failure` set when any of them is missing; nothing has
// been sent then.
- (nullable instancetype)initSelectingSender:(RunnerHIDSenderSelection)selectSender
                                     failure:(NSString * _Nullable __autoreleasing * _Nonnull)failure;

- (const RunnerHIDFunctions *)functions;
- (CFTypeRef)client;
- (uint64_t)sender;

@end

NS_ASSUME_NONNULL_END

#endif
