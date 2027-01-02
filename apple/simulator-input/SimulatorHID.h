#pragma once

#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach_time.h>

// Shared Simulator IOKit ABI, service selection and event encoding.
// Each caller owns its client, contact lifetime and delivery checks.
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

// On iOS 26.2 and 26.5 an integrated touchscreen can lack both a display UUID and a Transport.
static inline BOOL RunnerIsBuiltInTouchscreen(const RunnerHIDFunctions *functions, CFTypeRef service) {
  id builtIn = CFBridgingRelease(functions->copyServiceProperty(service, CFSTR("Built-In")));
  if (![builtIn isEqual:@1]) return NO;
  id integrated = CFBridgingRelease(functions->copyServiceProperty(service, CFSTR("DisplayIntegrated")));
  if (integrated) return [integrated isEqual:@1];
  id transport = CFBridgingRelease(functions->copyServiceProperty(service, CFSTR("Transport")));
  return [transport isEqual:@"CoreDevice"];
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
  BOOL requireSingleBuiltIn,
  uint64_t *sender,
  NSString * _Nullable __autoreleasing * _Nullable selection
) {
  if (selection) *selection = nil;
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
    NSString *serviceDisplayUUID = nil;
    RunnerServicePropertyRead displayRead = RunnerReadServiceStringProperty(
      functions, service, CFSTR("displayUUID"), &serviceDisplayUUID);
    if (requireSingleBuiltIn) {
      if (displayRead != RunnerServicePropertyMissing || !RunnerIsBuiltInTouchscreen(functions, service)) continue;
    } else if (serviceDisplayUUID != displayUUID && ![serviceDisplayUUID isEqualToString:displayUUID]) continue;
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
          if (selection) oldestCoreDeviceDescription = RunnerDescribeHIDService(functions, service, candidate);
        }
        break;
      case RunnerServicePropertyMissing:
        transportMissing += 1;
        missingCandidate = candidate;
        if (selection) missingDescription = RunnerDescribeHIDService(functions, service, candidate);
        break;
      case RunnerServicePropertyUnexpectedType:
        transportOtherType += 1;
        break;
    }
  }
  if (serviceList != NULL) CFRelease(serviceList);
  // Without a UUID a second built-in panel is ambiguous even if its registry ID is unreadable.
  if (requireSingleBuiltIn && onDisplay != 1) return @"the main display requires one built-in touchscreen";
  if (coreDevice > 0) {
    *sender = oldestCoreDevice;
    if (selection) *selection = oldestCoreDeviceDescription;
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
    if (selection) *selection = missingDescription;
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

// IOHIDDigitizerEventMask bits (IOHIDFamily IOHIDEventTypes.h). A real edge swipe on a simulator
// carries Range/Touch/Position plus SwipeLocked and the swipe direction on every frame.
static const uint32_t RunnerDigitizerRange = 1u << 0;
static const uint32_t RunnerDigitizerTouch = 1u << 1;
static const uint32_t RunnerDigitizerPosition = 1u << 2;
static const uint32_t RunnerDigitizerCancel = 1u << 7;
// IOHIDEventField values of the digitizer event type (11).
static const uint32_t RunnerDigitizerFieldMajorRadius = (11u << 16) | 20u;
static const uint32_t RunnerDigitizerFieldMinorRadius = (11u << 16) | 21u;
static const uint32_t RunnerDigitizerFieldIsDisplayIntegrated = (11u << 16) | 25u;

static const uint32_t RunnerTransducerHand = 3;
static const uint32_t RunnerFingerIdentity = 2;
static const double RunnerFingerRadius = 0.04;
static const double RunnerFingerPressure = 0.5;

// Return a retained hand with one child per contact. Contact order defines
// finger identity and must stay fixed from touch-down through lift or cancel.
static inline RunnerHIDEventRef _Nullable SimulatorCreateHandFrame(
  const RunnerHIDFunctions *functions,
  uint64_t sender,
  const CGPoint *points,
  uint32_t count,
  uint32_t mask,
  Boolean touching
) {
  if (!count) return NULL;
  const uint64_t timestamp = mach_absolute_time();
  RunnerHIDEventRef hand = functions->createDigitizerEvent(
    kCFAllocatorDefault, timestamp, RunnerTransducerHand, 0, 0, mask, 0,
    points[0].x, points[0].y, 0, 0, 0, touching, touching, 0);
  if (!hand) return NULL;
  functions->setIntegerValue(hand, RunnerDigitizerFieldIsDisplayIntegrated, 1);
  for (uint32_t i = 0; i < count; ++i) {
    RunnerHIDEventRef finger = functions->createFingerEvent(
      kCFAllocatorDefault, timestamp, i + 1, RunnerFingerIdentity + i, mask, points[i].x, points[i].y,
      0, touching ? RunnerFingerPressure : 0, 0, touching, touching, 0);
    if (!finger) {
      CFRelease(hand);
      return NULL;
    }
    functions->setFloatValue(finger, RunnerDigitizerFieldMajorRadius, RunnerFingerRadius);
    functions->setFloatValue(finger, RunnerDigitizerFieldMinorRadius, RunnerFingerRadius);
    functions->appendEvent(hand, finger, 0);
    CFRelease(finger);
  }
  functions->setSenderID(hand, sender);
  return hand;
}

NS_ASSUME_NONNULL_END
