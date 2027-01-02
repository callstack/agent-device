// Sends serialized contacts from inside an iOS Simulator, without XCTest. Run it with `simctl spawn`.
//
// Send the next line only after a complete reply.
// stdin:  one JSON line {"expectedPid":pid,"points":[[ms,x,y,x2,y2,...],...]}, in portrait points.
//         {"prepare":true} waits for a sender with a delivery observer.
//         Keep stdin open: its end cancels the contact, so a host that dies leaves no finger down.
// stdout: one JSON line {"ok","reason","message","delivery",...}. `delivery` is what the caller may assume:
//         none (no touch was sent), cancelled (cancel sent, delivery unknown), unconfirmed (it may have acted), or complete.
//
// Two processes run. This one supervises (Supervisor.h), and its child sends the contact. Either one ends the
// contact when the other dies. Nothing is sent again after a failure.
//
// Build it with Entitlements.plist as its __TEXT,__entitlements section. Without that entitlement the
// simulator does not say whether it delivered a touch, and the observation service ends the sender.

#import "Contact.h"
#import "SimulatorHID.h"
#import "Supervisor.h"

#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <fcntl.h>
#import <mach/mach_time.h>
#import <objc/message.h>
#import <mach-o/dyld.h>
#import <pthread.h>
#import <spawn.h>

// The simulator must report the touch-down before the finger may lift, and well before a long press.
static const double kReceiptLimitMs = 250, kLiftReceiptLimitMs = 500;
// The app in front: how often it is read, and the maximum age of a reading before or during a touch.
static const double kFrontIntervalMs = 40, kFrontReadLimitMs = 100;
static const double kPrepareLimitMs = 10000, kStopLimitMs = 1500, kSupervisorMarginMs = 1000;
static const int kLink = 3;
static const size_t kMaxPoints = 2000;
static const double kMaxDurationMs = 10100; // 10 s hold plus the runner's 100 ms swipe travel.

static int (*copyAttribute)(CFTypeRef, long, CFTypeRef *);
static RunnerHIDFunctions hid;
typedef struct {
  _Atomic bool stop;              // the other side ended, or a signal came
  _Atomic int expected;           // foreground app
  _Atomic bool observing;         // reports from before the touch-down do not count
  ContactReceipts hand;
  unsigned fingers;
  _Atomic bool allDown;      // deliveries to the expected process
  _Atomic int stranger;           // another process that got a touch, or 0
  _Atomic bool lifting;
  _Atomic bool lifted;            // the expected process was told that the finger went up
  _Atomic double askedAt;         // the open question to the app, or -1
  _Atomic double answer[2];       // the newest answer: asked, answered
  _Atomic unsigned answers;       // odd while `answer` changes
  _Atomic unsigned failedReads;   // questions that ended without an answer
  _Atomic int front;              // the app in front, or 0
  _Atomic double frontAt;         // when that reading began
} Shared;
static Shared shared;
static _Atomic bool finished;
static dispatch_semaphore_t frontDone;
static dispatch_group_t watchers;
static pid_t supervisor;  // the parent that this process started with, never signalled
static uint64_t touchscreen;

static void waitUntil(double ms) {
  mach_timebase_info_data_t timebase;
  mach_timebase_info(&timebase);
  mach_wait_until((uint64_t)(ms * 1e6 * timebase.denom / timebase.numer));
}

typedef struct {
  NSString *reason, *message;
} Failure;
static Failure fail(NSString *reason, NSString *message) { return (Failure){reason, message}; }

static NSString *resolveFunctions(void) {
  NSString *failure = RunnerResolveHIDFunctions(&hid);
  if (failure) return failure;
  void *ax = dlopen("/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime", RTLD_NOW);
  void *quartz = dlopen("/System/Library/Frameworks/QuartzCore.framework/QuartzCore", RTLD_NOW);
  void *backboard = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW);
  if (ax) copyAttribute = dlsym(ax, "AXUIElementCopyAttributeValue");
  if (!ax || !quartz || !backboard) return @"AXRuntime, QuartzCore or BackBoardServices";
  return nil;
}

static id ask(id target, const char *selector) {
  const SEL name = sel_registerName(selector);
  return [target respondsToSelector:name] ? ((id (*)(id, SEL))objc_msgSend)(target, name) : nil;
}

// The sender survives between gestures. CADisplay caches its orientation until updated.
static NSString *displayRotation(id display) {
  SEL update = sel_registerName("update");
  if (![display respondsToSelector:update]) return nil;
  @try {
    ((void (*)(id, SEL))objc_msgSend)(display, update);
    return ask(display, "currentOrientation");
  } @catch (NSException *exception) {
    (void)exception;
    return nil;
  }
}

static int elementPid(id element) {
  const SEL name = sel_registerName("pid");
  return [element respondsToSelector:name] ? ((int (*)(id, SEL))objc_msgSend)(element, name) : 0;
}

static id frontApp(int *pid) {
  id app = ask(NSClassFromString(@"AXElement"), "primaryApp");
  *pid = elementPid(app);
  return app;
}

static BOOL supportsLegacyTouch(NSOperatingSystemVersion version) {
  return version.majorVersion == 26 && (version.minorVersion == 2 || version.minorVersion == 5);
}
// Even an unlit second panel can become active while a contact or edit is in progress.
static NSString *displayRefusal(id display, NSArray *displays) {
  const SEL displayType = sel_registerName("displayType");
  NSUInteger builtIn = 0;
  for (id panel in displays) {
    if (![panel respondsToSelector:displayType]) return @"the display type is unknown";
    if (((long (*)(id, SEL))objc_msgSend)(panel, displayType) != 0) continue;
    if (![display isEqual:panel]) return @"a secondary built-in panel is present";
    builtIn++;
  }
  return builtIn == 1 ? nil : @"a single built-in display is required";
}
static NSString *selectTouchscreen(CFTypeRef client, NSString *uuid, uint64_t *sender) {
  NSString *failure = RunnerSelectHIDServiceSender(
    &hid, client, RunnerDigitizerUsagePage, RunnerTouchScreenUsage, @"touchscreen", @"the main display",
    uuid, uuid == nil, sender, NULL);
  if (failure) return failure;
  return *sender ? nil : @"the touchscreen service has no registry identity";
}

static NSString *selectSender(CFTypeRef client, id display, uint64_t *sender) {
  NSString *uuid = ask(display, "uniqueId");
  if (!uuid && !supportsLegacyTouch(NSProcessInfo.processInfo.operatingSystemVersion)) return @"the main display has no identity";
  return selectTouchscreen(client, uuid, sender);
}

static CFTypeRef createFrame(const ContactFrame *frame, CGSize screen, uint32_t mask, Boolean touching) {
  CGPoint normalized[kMaxContacts];
  if (frame->fingers > kMaxContacts) return NULL;
  for (size_t i = 0; i < frame->fingers; ++i) {
    const Position at = frame->positions[i];
    normalized[i] = CGPointMake(at.x / screen.width, at.y / screen.height);
  }
  return SimulatorCreateHandFrame(&hid, touchscreen, normalized, (uint32_t)frame->fingers, mask, touching);
}

static void *watchLink(void *unused) {
  if (superviseAwaitStop(kLink, supervisor, &finished)) atomic_store(&shared.stop, true);
  dispatch_group_leave(watchers);
  return unused;
}
static void onSignal(int signal) {
  (void)signal;
  atomic_store(&shared.stop, true);
}

// backboardd reports each delivery of a touch, with the process that got it.
// On iOS 26.2 and 26.5 the evidence is a PID-matched lift only. It cannot correlate a down identifier.
static BOOL reportsTouchDown;
static _Atomic uint64_t deliveryEpoch;
@interface DeliveryObserver : NSObject
@end
@implementation DeliveryObserver
- (void)touchDeliveryDidObserveOccurrence:(id)occurrence {
  [self receive:occurrence epoch:atomic_load(&deliveryEpoch)];
}
- (void)receive:(id)occurrence epoch:(uint64_t)epoch {
  @synchronized (self) {
    if (epoch != atomic_load(&deliveryEpoch)) return;
    [self record:occurrence];
  }
}
- (void)touchUpOccuredForIdentifier:(unsigned)identifier detached:(BOOL)detached context:(unsigned)context pid:(int)pid {
  (void)detached, (void)context;
  const uint64_t epoch = atomic_load(&deliveryEpoch);
  @synchronized (self) {
    if (epoch != atomic_load(&deliveryEpoch)) return;
    if (!reportsTouchDown && [self isExpected:pid] && atomic_load(&shared.lifting)) {
      atomic_store(&shared.lifted, recordReceipt(&shared.hand, shared.fingers, identifier, true, true));
    }
  }
}
- (void)record:(id)occurrence {
  const SEL kindSelector = sel_registerName("kind");
  const SEL identifierSelector = sel_registerName("touchIdentifier");
  if (![occurrence respondsToSelector:kindSelector] || ![occurrence respondsToSelector:identifierSelector]) return;
  const SEL pidSelector = sel_registerName("pid");
  if (![occurrence respondsToSelector:pidSelector] ||
      ![self isExpected:((int (*)(id, SEL))objc_msgSend)(occurrence, pidSelector)]) return;
  const NSInteger kind = ((NSInteger (*)(id, SEL))objc_msgSend)(occurrence, kindSelector);
  const uint64_t identifier = ((uint64_t (*)(id, SEL))objc_msgSend)(occurrence, identifierSelector);
  // iOS 27 reports down (1) and up (2) as occurrences on the same observer.
  if (kind != 1 && kind != 2) return;
  const BOOL lift = kind == 2;
  if (lift != atomic_load(&shared.lifting)) return;
  const bool complete = recordReceipt(&shared.hand, shared.fingers, identifier, lift, false);
  if (lift) atomic_store(&shared.lifted, complete);
  else atomic_store(&shared.allDown, complete);
}
// A report without a process proves nothing, neither for the contact nor against it.
- (BOOL)isExpected:(int)pid {
  if (!atomic_load(&shared.observing) || pid <= 0) return NO;
  if (pid == atomic_load(&shared.expected)) return YES;
  atomic_store(&shared.stranger, pid);
  return NO;
}
@end

static DeliveryObserver *observer;

// A callback already waiting for the observer lock belongs to the previous phase.
// Only a fully acknowledged contact can reuse this sender.
static void dispatchBoundary(CFTypeRef client, RunnerHIDEventRef event, BOOL lift) {
  @synchronized (observer) {
    hid.dispatchEvent(client, event);
    atomic_fetch_add(&deliveryEpoch, 1);
    atomic_store(&shared.lifting, lift);
    atomic_store(&shared.observing, true);
  }
}

static BOOL observeDelivery(void) {
  if (observer) return YES;
  id service = ask(NSClassFromString(@"BKSTouchDeliveryObservationService"), "sharedInstance");
  const SEL add = sel_registerName("addObserver:forOccurrenceKinds:");
  reportsTouchDown = [service respondsToSelector:add];
  const SEL legacy = sel_registerName("addObserver:");
  if (!reportsTouchDown && (!supportsLegacyTouch(NSProcessInfo.processInfo.operatingSystemVersion) || ![service respondsToSelector:legacy])) return NO;
  observer = [DeliveryObserver new];
  @try {
    if (!reportsTouchDown) ((void (*)(id, SEL, id))objc_msgSend)(service, legacy, observer);
    else ((void (*)(id, SEL, id, id))objc_msgSend)(service, add, observer, @[@0, @1, @2, @3, @4, @5]);
    return YES;
  } @catch (NSException *exception) {
    return NO;
  }
}

static void readFront(void) {
  @autoreleasepool {
    const double began = nowMs();
    const int pid = elementPid(ask(NSClassFromString(@"AXElement"), "primaryApp"));
    atomic_store(&shared.front, pid);
    atomic_store(&shared.frontAt, began);
  }
}
// The age budget includes the AX call. Count the interval from its start too.
static double frontDelayMs(double now) {
  return fmax(0, atomic_load(&shared.frontAt) + kFrontIntervalMs - now);
}

static void *watchFront(void *unused) {
  while (true) {
    const double delay = frontDelayMs(nowMs());
    if (!dispatch_semaphore_wait(frontDone, dispatch_time(DISPATCH_TIME_NOW, delay * NSEC_PER_MSEC))) break;
    readFront();
    if (atomic_load(&shared.front) != atomic_load(&shared.expected)) break;
  }
  dispatch_group_leave(watchers);
  return unused;
}

// Asks the app for one attribute at a time. UIKit answers on the app's main thread, so the answer shows
// that this thread ran after the question. It does not show that the app handled a touch.
static void *watchApp(void *element) {
  while (!atomic_load(&finished)) {
    const double asked = nowMs();
    atomic_store(&shared.askedAt, asked);
    CFTypeRef value = NULL;
    const int error = copyAttribute(element, 5004, &value);
    const double answered = nowMs();
    if (value) CFRelease(value);
    if (error) atomic_fetch_add(&shared.failedReads, 1);
    else {
      atomic_fetch_add(&shared.answers, 1);
      atomic_store(&shared.answer[0], asked);
      atomic_store(&shared.answer[1], answered);
      atomic_fetch_add(&shared.answers, 1);
    }
    // The question closes last, so that the lift check cannot miss how it ended.
    atomic_store(&shared.askedAt, -1);
    usleep(3000);
  }
  CFRelease(element);
  dispatch_group_leave(watchers);
  return NULL;
}
static BOOL takeAnswer(unsigned *seen, double *asked, double *answered) {
  const unsigned count = atomic_load(&shared.answers);
  if (count == *seen || count % 2) return NO;
  *asked = atomic_load(&shared.answer[0]);
  *answered = atomic_load(&shared.answer[1]);
  if (atomic_load(&shared.answers) != count) return NO;
  *seen = count;
  return YES;
}

static Failure admitFront(double age) {
  if (atomic_load(&shared.front) != atomic_load(&shared.expected)) {
    return fail(@"foreground-changed", @"the expected app is not in front; nothing was sent");
  }
  // Leave the watcher half the age budget to finish its next read.
  if (age > kFrontReadLimitMs / 2) {
    return fail(@"foreground-unproven", @"the simulator took too long to name the app in front; nothing was sent");
  }
  return (Failure){0};
}

static BOOL start(void *(*body)(void *), void *argument) {
  if (!watchers) watchers = dispatch_group_create();
  pthread_attr_t attributes;
  pthread_attr_init(&attributes);
  pthread_attr_set_qos_class_np(&attributes, QOS_CLASS_USER_INTERACTIVE, 0);
  pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
  dispatch_group_enter(watchers);
  pthread_t thread;
  const int error = pthread_create(&thread, &attributes, body, argument);
  pthread_attr_destroy(&attributes);
  if (error) dispatch_group_leave(watchers);
  return error == 0;
}

typedef struct {
  id alert;
  NSString *delivery;
  Failure failure;
} Outcome;

// Why a contact with its finger down may not go on. It is asked before every event, so nothing follows a reason.
static Failure stopReason(double began) {
  const double now = nowMs();
  if (atomic_load(&shared.stop)) return fail(@"stopped", @"the host stopped the contact; a cancel was sent");
  const int stranger = atomic_load(&shared.stranger);
  if (stranger) return fail(@"wrong-receiver", [NSString stringWithFormat:@"process %d got the touch; a cancel was sent", stranger]);
  const double frontAt = atomic_load(&shared.frontAt);
  if (atomic_load(&shared.front) != atomic_load(&shared.expected)) {
    return fail(@"foreground-changed", @"the expected app is no longer in front; a cancel was sent");
  }
  if (now - frontAt > kFrontReadLimitMs) {
    return fail(@"foreground-unproven", @"the simulator stopped naming the app in front; a cancel was sent");
  }
  if (reportsTouchDown && !atomic_load(&shared.allDown) && now - began > kReceiptLimitMs) {
    return fail(@"input-lost", @"the simulator did not report the touch-down; a cancel was sent");
  }
  return (Failure){0};
}

typedef struct {
  CFTypeRef client, cancel;
} Ending;
static void dispatchCancel(void *context) {
  const Ending *ending = context;
  hid.setTimeStamp(ending->cancel, mach_absolute_time());
  hid.dispatchEvent(ending->client, ending->cancel);
  // The event leaves with the client's queue, not with the call.
  usleep(100000);
}

typedef struct { uint64_t touchscreen; double receiverDeadline; } ContactOrder;

static Outcome perform(CFTypeRef client, const ContactFrame *points, size_t count, CGSize screen, NSString *rotation, double receiverDeadline, BOOL settled) {
  Outcome outcome = {.delivery = @"none"};
  const ContactFrame from = points[0], to = points[count - 1];
  const double distance = hypot(to.positions[0].x - from.positions[0].x, to.positions[0].y - from.positions[0].y);
  unsigned seen = 0;
  double asked = 0, answered = 0, promptMs = 0;
  if (settled) {
    const double limit = nowMs() + kStartLimitMs;
    int answers = 0;
    // The first answer also pays for the connection, so the second one is the measure.
    while (answers < 2 && nowMs() < limit && !atomic_load(&shared.stop)) {
      if (takeAnswer(&seen, &asked, &answered)) answers++;
      waitUntil(nowMs() + 1);
    }
    if (answers < 2) {
      outcome.failure = fail(@"app-unresponsive", @"the app in front did not answer before the scroll; nothing was sent");
      return outcome;
    }
    promptMs = contactPromptLimit(answered - asked);
  }
  Class displays = NSClassFromString(@"CADisplay");
  id display = ask(displays, "mainDisplay");
  uint64_t current = 0;
  if (displayRefusal(display, ask(displays, "displays")) || selectSender(client, display, &current) || current != touchscreen) {
    outcome.failure = fail(@"unavailable", @"the touchscreen identity could not be confirmed; nothing was sent");
    return outcome;
  }
  CFTypeRef cancel = createFrame(&from, screen, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerCancel, false);

  frontDone = dispatch_semaphore_create(0);
  // The last steps before the touch-down. The app in front is read here, not taken from an earlier reading.
  readFront();
  const BOOL oriented = [rotation isEqual:displayRotation(display)];
  CFTypeRef down = createFrame(&from, screen, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerPosition, true);
  const double checkedAt = atomic_load(&shared.frontAt);
  const Failure foreground = admitFront(nowMs() - checkedAt);
  if (!cancel || !down) outcome.failure = fail(@"unavailable", @"the touch events could not be created; nothing was sent");
  else if (!oriented) outcome.failure = fail(@"orientation-unverified", @"the display orientation does not match the contact; nothing was sent");
  else if (foreground.reason) outcome.failure = foreground;
  else if (atomic_load(&shared.stop)) {
    outcome.failure = fail(@"stopped", @"the host stopped the contact; nothing was sent");
  } else if (!superviseRequestGrant(kLink, supervisor, &shared.stop) || !start(watchLink, NULL)) {
    outcome.failure = fail(@"stopped", @"no live supervisor granted the contact; nothing was sent");
  } else if (!frontDone || !start(watchFront, NULL)) {
    outcome.failure = fail(@"foreground-unproven", @"the foreground watcher could not start; nothing was sent");
  } else if (receiverDeadline && nowMs() >= receiverDeadline) {
    outcome.failure = fail(@"receiver-expired", @"the receiver check expired; nothing was sent");
  } else {
    // From here on the supervisor ends the contact if this process cannot.
    if (write(kLink, "D", 1) != 1) outcome.failure = fail(@"unavailable", @"the supervisor is gone; nothing was sent");
    else {
      outcome.failure = superviseLinkLive(kLink, supervisor, &shared.stop)
        ? admitFront(nowMs() - checkedAt)
        : fail(@"stopped", @"the host stopped the contact; nothing was sent");
      if (!outcome.failure.reason && receiverDeadline && nowMs() >= receiverDeadline)
        outcome.failure = fail(@"receiver-expired", @"the receiver check expired; nothing was sent");
      if (outcome.failure.reason) write(kLink, "E", 1);
    }
  }
  if (outcome.failure.reason) {
    if (cancel) CFRelease(cancel);
    if (down) CFRelease(down);
    return outcome;
  }

  const double began = nowMs();
  dispatchBoundary(client, down, NO);
  CFRelease(down);
  outcome.delivery = @"cancelled";
  double travelAt = -1, travelEnded = -1, planned = 0;
  SettleGate gate = {0};
  ContactFrame at = from;
  size_t segment = 1;
  unsigned failedReads = atomic_load(&shared.failedReads);
  while (true) {
    planned = !settled && planned < to.ms ? fmin(planned + kFrameMs, to.ms) : planned + kFrameMs;
    waitUntil(began + planned);
    const double now = nowMs(), late = now - began - planned;
    outcome.failure = late > kStallLimitMs ? fail(@"host-stalled", @"the host held the contact up; a cancel was sent") : stopReason(began);
    if (!outcome.failure.reason && ![rotation isEqual:displayRotation(display)]) {
      outcome.failure = fail(@"orientation-unverified", @"the display rotated during contact; a cancel was sent");
    }
    if (!outcome.failure.reason && settled && travelAt < 0 && now - began > kStartLimitMs) {
      outcome.failure = fail(@"app-unresponsive", @"the app did not answer after the touch-down; the contact was cancelled");
    }
    if (!outcome.failure.reason && travelEnded >= 0 && now - travelEnded > kSettleLimitMs) {
      outcome.failure = fail(@"app-unresponsive", @"the app did not keep up with the scroll; the contact was cancelled, and the content may have moved");
    }
    if (outcome.failure.reason) break;
    // A missed frame is not made up for: that would send a burst of moves.
    planned = fmax(planned, floor((now - began) / kFrameMs) * kFrameMs);

    ContactFrame next = at;
    if (!settled) {
      next = frameAt(points, count, &segment, now - began);
    } else {
      double along = contactEdge(distance);
      if (travelAt >= 0 && travelEnded < 0) {
        along = contactTravel(distance, to.ms, now - travelAt);
        if (now - travelAt >= to.ms) {
          travelEnded = now;
          gate = settleGate(promptMs, now);
        }
      } else if (travelEnded >= 0) {
        along = contactCreep(distance, now - travelEnded);
      }
      next.positions[0].x = from.positions[0].x + (to.positions[0].x - from.positions[0].x) * along / distance;
      next.positions[0].y = from.positions[0].y + (to.positions[0].y - from.positions[0].y) * along / distance;
    }
    if (moved(&next, &at)) {
      CFTypeRef move = createFrame(&next, screen, RunnerDigitizerPosition, true);
      if (!move) {
        outcome.failure = fail(@"unavailable", @"a move could not be created; a cancel was sent");
        break;
      }
      hid.dispatchEvent(client, move);
      CFRelease(move);
      at = next;
    }

    // Read the open question first: the result of a closed one is then already published.
    const double openSince = atomic_load(&shared.askedAt);
    if (settled && takeAnswer(&seen, &asked, &answered)) {
      if (travelAt < 0) {
        if (asked >= began + kShownMs) travelAt = nowMs();
      } else if (travelEnded >= 0) {
        settleAnswer(&gate, asked, answered);
      }
    }
    const unsigned failures = atomic_load(&shared.failedReads);
    if (failures != failedReads) settleRestart(&gate);
    failedReads = failures;
    const BOOL done = settled ? travelEnded >= 0 && settleMayLift(&gate, openSince, nowMs()) : now - began >= to.ms;
    if (!done || (reportsTouchDown && !atomic_load(&shared.allDown))) continue;
    outcome.failure = stopReason(began);
    break;
  }

  CFTypeRef lift = outcome.failure.reason ? NULL : createFrame(&at, screen, RunnerDigitizerRange | RunnerDigitizerTouch, false);
  if (!lift && !outcome.failure.reason) outcome.failure = fail(@"unavailable", @"the lift could not be created; a cancel was sent");
  if (!lift) {
    dispatchCancel(&(Ending){client, cancel});
    write(kLink, "E", 1);
    CFRelease(cancel);
    return outcome;
  }
  const double ended = nowMs();
  dispatchBoundary(client, lift, YES);
  write(kLink, "E", 1);
  CFRelease(lift);
  CFRelease(cancel);
  while (!atomic_load(&shared.lifted) && !atomic_load(&shared.stranger) && nowMs() - ended < kLiftReceiptLimitMs) waitUntil(nowMs() + 1);
  const int stranger = atomic_load(&shared.stranger);
  const BOOL confirmed = !stranger && (!reportsTouchDown || atomic_load(&shared.allDown)) && atomic_load(&shared.lifted);
  outcome.delivery = confirmed ? @"complete" : @"unconfirmed";
  if (stranger) {
    outcome.failure = fail(@"wrong-receiver", [NSString stringWithFormat:@"process %d received the contact; the lift was sent and the app may have acted", stranger]);
  } else if (!confirmed) {
    outcome.failure = fail(@"input-lost", @"the simulator did not confirm that the expected app got the touch and its lift; it may have acted");
  }
  return outcome;
}

static NSData *readLine(int input) {
  NSMutableData *line = [NSMutableData data];
  char byte;
  while (line.length < 1 << 20 && read(input, &byte, 1) == 1) {
    if (byte == '\n') return line;
    [line appendBytes:&byte length:1];
  }
  return nil;
}

static Position panelPosition(double x, double y, CGSize screen, NSString *rotation) {
  if ([rotation isEqual:@"rot90"]) return (Position){y, fmin(screen.height - x, nextafter(screen.height, 0))};
  if ([rotation isEqual:@"rot270"]) return (Position){fmin(screen.width - y, nextafter(screen.width, 0)), x};
  return (Position){x, y};
}

static ContactFrame *parsePlan(NSDictionary *plan, CGSize screen, size_t *count) {
  if (![plan isKindOfClass:NSDictionary.class]) return NULL;
  NSArray *rows = plan[@"points"];
  NSNumber *expected = plan[@"expectedPid"];
  if (![expected isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)expected) == CFBooleanGetTypeID() || expected.intValue <= 0 || expected.doubleValue != expected.intValue) return NULL;
  if (![rows isKindOfClass:NSArray.class] || rows.count < 2 || rows.count > kMaxPoints) return NULL;
  NSArray *first = rows.firstObject;
  if (![first isKindOfClass:NSArray.class] || first.count < 3 || first.count > 1 + 2 * kMaxContacts || first.count % 2 == 0) return NULL;
  const size_t fingers = (first.count - 1) / 2;
  id flag = plan[@"settled"];
  if (flag && CFGetTypeID((__bridge CFTypeRef)flag) != CFBooleanGetTypeID()) return NULL;
  const BOOL settled = [flag boolValue];
  if (settled && (fingers != 1 || rows.count != 2 || !plan[@"viewport"])) return NULL;
  id rotation = plan[@"rotation"];
  if (rotation && ![@"rot90" isEqual:rotation] && ![@"rot270" isEqual:rotation]) return NULL;
  NSArray *viewport = plan[@"viewport"];
  if (plan[@"alert"] && (viewport || rotation || fingers != 1 || rows.count != 2 ||
      ![plan[@"choice"] isKindOfClass:NSDictionary.class])) return NULL;
  CGSize bounds = screen;
  if (viewport) {
    if (rotation) bounds = CGSizeMake(screen.height, screen.width);
    if (![@[@(bounds.width), @(bounds.height)] isEqual:viewport]) return NULL;
  }
  ContactFrame *points = calloc(rows.count, sizeof *points);
  if (!points) return NULL;
  for (NSUInteger index = 0; index < rows.count; index++) {
    NSArray *row = rows[index];
    if (![row isKindOfClass:NSArray.class] || row.count != first.count) goto invalid;
    for (id value in row) if (![value isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) goto invalid;
    const double ms = [row[0] doubleValue];
    if (!isfinite(ms) || (index ? ms < points[index - 1].ms : ms != 0) || ms > kMaxDurationMs) goto invalid;
    points[index].ms = ms;
    points[index].fingers = fingers;
    for (size_t i = 0; i < fingers; i++) {
      const size_t offset = 2 * i + 1;
      const double x = [row[offset] doubleValue], y = [row[offset + 1] doubleValue];
      if (!(x >= 0 && y >= 0 && x < bounds.width && y < bounds.height)) goto invalid;
      points[index].positions[i] = panelPosition(x, y, screen, viewport ? rotation : nil);
    }
  }
  if (rotation && !viewport && (fingers != 1 || rows.count != 2 || moved(points, &points[1]))) goto invalid;
  if (plan[@"alert"] && (points[1].ms != 50 || moved(points, &points[1]))) goto invalid;
  *count = rows.count;
  if (points[*count - 1].ms <= 0 || (settled && (!moved(points, &points[1]) || points[1].ms < 16 || points[1].ms > 10000))) goto invalid;
  return points;
invalid:
  free(points);
  return NULL;
}

static BOOL screenSize(CGSize *screen) {
  NSDictionary *environment = NSProcessInfo.processInfo.environment;
  const double scale = [environment[@"SIMULATOR_MAINSCREEN_SCALE"] doubleValue];
  *screen = CGSizeMake([environment[@"SIMULATOR_MAINSCREEN_WIDTH"] doubleValue] / scale,
                       [environment[@"SIMULATOR_MAINSCREEN_HEIGHT"] doubleValue] / scale);
  return screen->width > 0 && screen->height > 0 && isfinite(screen->width) && isfinite(screen->height);
}

#include "TextInput.h"
#include "Alert.h"

static NSData *reportLine(Outcome outcome) {
  NSMutableDictionary *report = [@{
    @"ok": outcome.failure.reason ? @NO : @YES, @"delivery": outcome.delivery,
  } mutableCopy];
  if ([outcome.delivery isEqual:@"complete"] && shared.hand.anonymousLifts)
    report[@"receipt"] = shared.hand.anonymousDowns ? @"pid-down-lift-count" : @"pid-lift-count";
  if (outcome.alert) report[@"alert"] = outcome.alert;
  report[@"reason"] = outcome.failure.reason;
  report[@"message"] = outcome.failure.message;
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:report options:0 error:NULL] mutableCopy];
  [line appendBytes:"\n" length:1];
  return line;
}

static void stopWatchers(Outcome outcome) {
  atomic_store(&finished, true);
  if (frontDone) dispatch_semaphore_signal(frontDone);
  // A stalled AX read forfeits reuse, never a confirmed lift. Failed senders already exit.
  if (!outcome.failure.reason && dispatch_group_wait(watchers, dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC))) {
    atomic_store(&shared.stop, true);
  }
}

// The child. It reads the touchscreen and the plan from the link, which its supervisor has checked.

static Outcome sendContact(void) {
  Outcome outcome = {.delivery = @"none", .failure = fail(@"unavailable", @"the contact could not be prepared; nothing was sent")};
  CGSize screen;
  ContactOrder order;
  if (!screenSize(&screen) || recv(kLink, &order, sizeof order, MSG_WAITALL) != sizeof order) return outcome;
  touchscreen = order.touchscreen;
  NSData *line = readLine(kLink);
  if (!line) return outcome;
  NSDictionary *plan = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
  size_t count = 0;
  ContactFrame *points = parsePlan(plan, screen, &count);
  CFTypeRef client = hid.createClient(kCFAllocatorDefault);
  if (!points || !client) {
    free(points);
    if (client) CFRelease(client);
    return outcome;
  }
  atomic_store(&shared.stranger, 0);
  shared.hand = (ContactReceipts){0};
  shared.fingers = (unsigned)points[0].fingers;
  atomic_store(&shared.allDown, false);
  atomic_store(&shared.lifting, false);
  atomic_store(&shared.lifted, false);
  atomic_store(&shared.expected, [plan[@"expectedPid"] intValue]);
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
  id owner = ask(NSClassFromString(@"AXElement"), "primaryApp");
  const BOOL settled = [plan[@"settled"] boolValue];
  if (elementPid(owner) != atomic_load(&shared.expected)) {
    outcome.failure = fail(@"foreground-changed", @"the expected app is not in front; nothing was sent");
  } else {
    BOOL ready = !settled;
    if (settled && copyAttribute) {
      id wrapper = ask(owner, "uiElement");
      const SEL raw = sel_registerName("axElement");
      CFTypeRef element = [wrapper respondsToSelector:raw] ? ((CFTypeRef (*)(id, SEL))objc_msgSend)(wrapper, raw) : NULL;
      atomic_store(&shared.answers, 0);
      atomic_store(&shared.askedAt, -1);
      if (element) {
        ready = start(watchApp, (void *)CFRetain(element));
        if (!ready) CFRelease(element);
      }
    }
    NSString *turn = plan[@"rotation"] ?: @"rot0";
    if (plan[@"alert"]) {
      Position point = points[0].positions[0];
      id button = matchingDialogButton(plan, screen, point);
      // The final receiver window includes the live hit, not the dialog tree walk.
      double expiry = nowMs() + kFrontReadLimitMs;
      if (!order.receiverDeadline || expiry < order.receiverDeadline) order.receiverDeadline = expiry;
      if (button && [button isEqual:receiverAtPoint(CGPointMake(point.x, point.y))])
        turn = plan[@"choice"][@"observation"][@"rotation"];
      else turn = nil;
    }
    if (!turn) outcome.failure = fail(@"alert-changed", @"the alert or its button changed before dispatch");
    else if (ready) outcome = perform(client, points, count, screen, turn, order.receiverDeadline, settled);
    else outcome.failure = fail(@"app-unresponsive", @"the app cannot be observed for scrolling; nothing was sent");
  }
  @synchronized (observer) {
    atomic_store(&shared.observing, false);
  }
  stopWatchers(outcome);
  CFRelease(client);
  free(points);
  return outcome;
}

// Starts the child in its own session, so that the end of this process does not have to be its end.
static pid_t spawnSender(int *link) {
  int ends[2];
  char path[PATH_MAX];
  uint32_t length = sizeof path;
  if (_NSGetExecutablePath(path, &length) || socketpair(AF_UNIX, SOCK_STREAM, 0, ends)) return -1;
  // Above every descriptor that the child gets, so that the copy to kLink is a real one.
  const int far = fcntl(ends[1], F_DUPFD, 10);
  close(ends[1]);
  posix_spawnattr_t attributes;
  posix_spawnattr_init(&attributes);
  // The child must not hold this end of the link: it would then never hear that this process ended.
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT);
  posix_spawn_file_actions_t files;
  posix_spawn_file_actions_init(&files);
  for (int fd = 0; fd < 3; fd++) posix_spawn_file_actions_addopen(&files, fd, "/dev/null", O_RDWR, 0);
  posix_spawn_file_actions_adddup2(&files, far, kLink);
  extern char **environ;
  pid_t pid = -1;
  const int error = far < 0 ? EMFILE : posix_spawn(&pid, path, &files, &attributes, (char *[]){path, "send", NULL}, environ);
  posix_spawn_file_actions_destroy(&files);
  posix_spawnattr_destroy(&attributes);
  if (far >= 0) close(far);
  if (error) {
    close(ends[0]);
    return -1;
  }
  struct pollfd channel = {.fd = ends[0], .events = POLLIN};
  char ack = 0;
  if (poll(&channel, 1, 10000) <= 0 || read(ends[0], &ack, 1) != 1 || ack != 'P') {
    close(ends[0]);
    superviseReap(pid, true, kReapLimitMs);
    return -1;
  }
  *link = ends[0];
  return pid;
}

static BOOL sendAll(int link, const void *bytes, size_t length) {
  for (size_t sent = 0; sent < length;) {
    const ssize_t count = send(link, (const char *)bytes + sent, length - sent, 0);
    if (count > 0) sent += count;
    else if (count == 0 || errno != EINTR || atomic_load(&shared.stop)) return NO;
  }
  return YES;
}

typedef struct { pid_t pid; int link; double receiverDeadline; } Sender;


static NSData *superviseContact(NSData *line, CGSize screen, Sender *worker, BOOL *ready) {
  Outcome outcome = {.delivery = @"none"};
  size_t count = 0;
  NSDictionary *plan = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
  const double deadline = worker->receiverDeadline;
  worker->receiverDeadline = 0;
  if ([plan isEqual:@{@"prepare": @YES, @"field": @YES}]) {
    // The supervisor edits fields itself. Open its AX connection before the host
    // starts checking the receiver, without retaining any foreground evidence.
    @autoreleasepool { (void)ask(NSClassFromString(@"AXElement"), "primaryApp"); }
    *ready = YES;
    worker->receiverDeadline = nowMs() + kFrontReadLimitMs;
    return reportLine(outcome);
  }
  BOOL receiver = [plan isEqual:@{@"prepare": @YES, @"receiver": @YES}];
  if (receiver || [plan isEqual:@{@"prepare": @YES}]) {
    if (!worker->pid) worker->pid = spawnSender(&worker->link);
    *ready = worker->pid > 0;
    // The host reads the receiver only after this acknowledgement. Both processes share uptime.
    if (*ready && receiver) worker->receiverDeadline = nowMs() + kFrontReadLimitMs;
    if (!*ready) outcome.failure = fail(@"unavailable", @"touch sender did not start");
    return reportLine(outcome);
  }
  Class displays = NSClassFromString(@"CADisplay");
  id display = ask(displays, "mainDisplay");
  NSString *refusal = displayRefusal(display, ask(displays, "displays"));
  if (refusal) {
    outcome.failure = fail(@"unavailable", refusal);
    return reportLine(outcome);
  }
  if ([plan isKindOfClass:NSDictionary.class] && (plan[@"text"] || plan[@"field"])) {
    if (!copyAttribute) {
      outcome.failure = fail(@"unavailable", @"text input requires the accessibility runtime");
      return reportLine(outcome);
    }
    if (deadline > nowMs())
      outcome = plan[@"field"] ? sendFieldKey(plan, deadline) : sendFieldText(plan, deadline);
    if ([outcome.delivery isEqual:@"none"] && nowMs() >= deadline)
      outcome.failure = fail(@"receiver-expired", @"the field check expired; nothing was sent");
    *ready = !outcome.failure.reason;
    return reportLine(outcome);
  }
  if ([plan isKindOfClass:NSDictionary.class] && [plan[@"alert"] isKindOfClass:NSString.class] && !plan[@"choice"]) {
    *ready = YES;
    outcome.alert = readDialog(plan[@"alert"], screen, nil) ?: @{};
    return reportLine(outcome);
  }
  // Pin the turn before both processes build their cancellation frames.
  if ([plan isKindOfClass:NSDictionary.class] && plan[@"viewport"]) {
    NSString *turn = displayRotation(display);
    if (plan[@"rotation"] || ![@[@"rot0", @"rot90", @"rot270"] containsObject:turn ?: @""]) {
      outcome.failure = fail(@"orientation-unverified", @"unknown gesture orientation; nothing was sent");
      return reportLine(outcome);
    }
    if (![turn isEqual:@"rot0"]) {
      NSMutableDictionary *oriented = [plan mutableCopy];
      oriented[@"rotation"] = turn;
      plan = oriented;
      line = [NSJSONSerialization dataWithJSONObject:plan options:0 error:NULL];
      if (!line) return reportLine(outcome);
    }
  }
  ContactFrame *points = parsePlan(plan, screen, &count);
  if (!points) {
    outcome.failure = fail(@"invalid-plan", [NSString stringWithFormat:@"a contact needs an app process and 2 or more points on the %gx%g screen, with rising times from 0; nothing was sent", screen.width, screen.height]);
    return reportLine(outcome);
  }
  // Prepare cancellation before the sender receives any coordinates.
  Ending ending = {.client = hid.createClient(kCFAllocatorDefault)};
  NSString *noSender = ending.client ? selectSender(ending.client, display, &touchscreen) : @"the simulator has no event system";
  if (!noSender) ending.cancel = createFrame(points, screen, RunnerDigitizerRange | RunnerDigitizerTouch | RunnerDigitizerCancel, false);
  if (ending.cancel && !worker->pid) worker->pid = spawnSender(&worker->link);
  const pid_t sender = ending.cancel ? worker->pid : -1;
  const int link = worker->link;
  const double duration = points[count - 1].ms;
  free(points);
  if (sender <= 0) {
    if (ending.client) CFRelease(ending.client);
    if (ending.cancel) CFRelease(ending.cancel);
    outcome.failure = fail(@"unavailable", [NSString stringWithFormat:@"%@; nothing was sent", noSender ?: @"the contact could not be prepared"]);
    return reportLine(outcome);
  }
  const struct timeval limit = {.tv_sec = 2};
  setsockopt(link, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
  ContactOrder header = {.touchscreen = touchscreen, .receiverDeadline = deadline};
  NSMutableData *order = [NSMutableData dataWithBytes:&header length:sizeof header];
  [order appendData:line];
  [order appendBytes:"\n" length:1];
  // No grant is possible if the order could not be written. Reap the idle sender directly.
  const BOOL ordered = sendAll(link, order.bytes, order.length);
  const Supervision supervision = {
    .sender = sender, .link = link, .host = STDIN_FILENO, .stop = &shared.stop, .cancel = dispatchCancel, .context = &ending,
    .prepareMs = kPrepareLimitMs,
    .contactMs = duration + ([plan[@"settled"] boolValue] ? kStartLimitMs + kSettleLimitMs : 0) + kReceiptLimitMs + kLiftReceiptLimitMs + kSupervisorMarginMs,
    .stopMs = kStopLimitMs,
  };
  const Supervised result = ordered ? supervise(&supervision)
    : (Supervised){.fenced = superviseReap(sender, true, kReapLimitMs)};
  if (!result.reusable) {
    close(link);
    worker->pid = 0;
  }
  CFRelease(ending.cancel);
  CFRelease(ending.client);
  *ready = result.reusable;
  // A report from a contact that this process had to end is not the last word on it.
  if (result.reusable || (result.reported && result.fenced && !result.cancelled)) {
    NSMutableData *report = [NSMutableData dataWithBytes:result.report length:result.length];
    [report appendBytes:"\n" length:1];
    return report;
  }
  // A sender that is not known to be gone may still act.
  const BOOL mayHaveActed = result.armed || !result.fenced;
  outcome.delivery = mayHaveActed ? @"unconfirmed" : @"none";
  outcome.failure = fail(result.stopped ? @"stopped" : result.timedOut ? @"sender-hung" : @"sender-died",
                         [NSString stringWithFormat:@"the process that sends the contact %@; %@", result.timedOut ? @"hung" : @"ended early",
                          !mayHaveActed ? @"nothing was sent" : !result.fenced ? @"its end was not confirmed, and it may have acted"
                          : result.cancelled ? @"a cancel was sent, and it may have acted" : @"the contact ended, and it may have acted"]);
  return reportLine(outcome);
}


int main(int argc, char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    const int stops[] = {SIGTERM, SIGINT, SIGHUP};
    if (argc >= 2 && !strcmp(argv[1], "send")) {
      supervisor = getppid();
      // Only the link stops the child, so that it hears one voice.
      for (int index = 0; index < 3; index++) signal(stops[index], SIG_IGN);
      if (resolveFunctions() || !observeDelivery()) _exit(1);
      // Open the AX connection while the app launches. Only sendContact checks the current owner.
      @autoreleasepool { (void)ask(NSClassFromString(@"AXElement"), "primaryApp"); }
      if (!sendAll(kLink, "P", 1)) _exit(1);
      while (true) {
        @autoreleasepool {
          atomic_store(&finished, false);
          Outcome result = sendContact();
          NSData *line = reportLine(result);
          // Only a confirmed lift and finished watchers permit another order.
          BOOL ready = !result.failure.reason && [result.delivery isEqual:@"complete"] && !atomic_load(&shared.stop);
          if (ready && !sendAll(kLink, "R", 1)) break;
          if (!sendAll(kLink, line.bytes, line.length) || !ready) break;
        }
      }
      _exit(0);
    }
    // An inherited SIG_IGN would reap the child by itself and free its process id for others.
    signal(SIGCHLD, SIG_DFL);
    struct sigaction action = {.sa_handler = onSignal};
    for (int index = 0; index < 3; index++) sigaction(stops[index], &action, NULL);
    Sender worker = {0};
    NSString *missing = resolveFunctions();
    do {
      @autoreleasepool {
        NSData *plan = readLine(STDIN_FILENO);
        if (!plan || atomic_load(&shared.stop)) break;
        CGSize screen;
        if (missing || !screenSize(&screen)) {
          Outcome error = {.delivery = @"none", .failure = fail(@"unavailable", missing ?: @"no display")};
          NSData *line = reportLine(error);
          fwrite(line.bytes, 1, line.length, stdout);
          fflush(stdout);
          break;
        }
        BOOL ready = NO;
        NSData *line = superviseContact(plan, screen, &worker, &ready);
        if (fwrite(line.bytes, 1, line.length, stdout) != line.length || fflush(stdout) || !ready) break;
      }
    } while (!atomic_load(&shared.stop));
    if (worker.pid > 0) {
      close(worker.link);
      superviseReap(worker.pid, true, kReapLimitMs);
    }
    _exit(0);
  }
}
