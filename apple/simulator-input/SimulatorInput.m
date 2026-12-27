// Sends one contact from inside an iOS Simulator, without XCTest. Run it with `simctl spawn`.
//
// stdin:  one JSON line {"points":[[x,y,ms],...],"settled":bool}, in portrait points. Keep stdin open:
//         its end cancels the contact, so a host that dies leaves no finger down.
// stdout: one JSON line {"ok","reason","message","delivery",...}. `delivery` is what the caller may assume:
//         none (no touch was sent), cancelled, unconfirmed or complete.
//
// Every exit after touch-down ends the contact, and nothing is sent twice. A second process, the guard, waits
// beside the contact: if this one is killed or hangs, the guard sends the touch-cancel.
//
// Build it with Entitlements.plist as its __TEXT,__entitlements section. Without that entitlement the
// simulator does not say whether it delivered a touch, and nothing is sent.

#import "Contact.h"

#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <objc/message.h>
#import <mach-o/dyld.h>
#import <poll.h>
#import <pthread.h>
#import <signal.h>
#import <spawn.h>
#import <stdatomic.h>
#import <sys/socket.h>
#import <unistd.h>

enum { kRange = 1 << 0, kTouch = 1 << 1, kPosition = 1 << 2, kCancel = 1 << 7 };
enum { kDigitizerEvent = 11, kHand = 3, kFinger = 2, kDigitizerPage = 13, kTouchScreen = 4 };
static const uint32_t kFieldMajorRadius = (kDigitizerEvent << 16) | 20, kFieldMinorRadius = (kDigitizerEvent << 16) | 21;
static const uint32_t kFieldDisplayIntegrated = (kDigitizerEvent << 16) | 25;
static const double kReceiptLimitMs = 500, kGuardMarginMs = 1000, kOwnerIntervalMs = 40;
static const size_t kMaxPoints = 2000;
static const double kMaxDurationMs = 10000;

static CFTypeRef (*createHandEvent)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t,
                                    double, double, double, double, double, Boolean, Boolean, uint32_t);
static CFTypeRef (*createFingerEvent)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double,
                                      double, double, double, Boolean, Boolean, uint32_t);
static void (*appendEvent)(CFTypeRef, CFTypeRef, uint32_t);
static void (*setInteger)(CFTypeRef, uint32_t, long);
static void (*setFloat)(CFTypeRef, uint32_t, double);
static void (*setSender)(CFTypeRef, uint64_t);
static void (*setTimeStamp)(CFTypeRef, uint64_t);
static CFTypeRef (*createClient)(CFAllocatorRef);
static CFArrayRef (*copyServices)(CFTypeRef);
static CFTypeRef (*copyProperty)(CFTypeRef, CFStringRef);
static CFTypeRef (*getRegistryID)(CFTypeRef);
static void (*dispatchEvent)(CFTypeRef, CFTypeRef);
static int (*copyAttribute)(CFTypeRef, long, CFTypeRef *);

typedef struct {
  _Atomic bool stop;              // the host closed stdin, or a signal came
  _Atomic int receiver;           // the process that the simulator gave our touch to
  _Atomic unsigned receipts;      // how many deliveries it reported since the touch-down
  _Atomic double receiptAt;       // when it reported the newest one
  _Atomic bool lifted;            // it reported that the finger went up
  _Atomic double askedAt;         // the open question to the app, or -1
  _Atomic double answer[2];       // the newest answer: asked, answered
  _Atomic unsigned answers;       // odd while `answer` changes
  _Atomic int owner;              // the app in front, or 0
} Shared;
static Shared shared;
static uint64_t touchscreen;

static double nowMs(void) {
  static double ticksToMs;
  if (ticksToMs == 0) {
    mach_timebase_info_data_t timebase;
    mach_timebase_info(&timebase);
    ticksToMs = (double)timebase.numer / timebase.denom / 1e6;
  }
  return mach_absolute_time() * ticksToMs;
}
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
  void *iokit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
  void *ax = dlopen("/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime", RTLD_NOW);
  void *quartz = dlopen("/System/Library/Frameworks/QuartzCore.framework/QuartzCore", RTLD_NOW);
  void *backboard = dlopen("/System/Library/PrivateFrameworks/BackBoardServices.framework/BackBoardServices", RTLD_NOW);
  if (!iokit || !ax || !quartz || !backboard) return @"IOKit, AXRuntime, QuartzCore or BackBoardServices";
  const struct { void *library; const char *name; void **slot; } symbols[] = {
    {iokit, "IOHIDEventCreateDigitizerEvent", (void **)&createHandEvent},
    {iokit, "IOHIDEventCreateDigitizerFingerEvent", (void **)&createFingerEvent},
    {iokit, "IOHIDEventAppendEvent", (void **)&appendEvent},
    {iokit, "IOHIDEventSetIntegerValue", (void **)&setInteger},
    {iokit, "IOHIDEventSetFloatValue", (void **)&setFloat},
    {iokit, "IOHIDEventSetSenderID", (void **)&setSender},
    {iokit, "IOHIDEventSetTimeStamp", (void **)&setTimeStamp},
    {iokit, "IOHIDEventSystemClientCreate", (void **)&createClient},
    {iokit, "IOHIDEventSystemClientCopyServices", (void **)&copyServices},
    {iokit, "IOHIDServiceClientCopyProperty", (void **)&copyProperty},
    {iokit, "IOHIDServiceClientGetRegistryID", (void **)&getRegistryID},
    {iokit, "IOHIDEventSystemClientDispatchEvent", (void **)&dispatchEvent},
    {ax, "AXUIElementCopyAttributeValue", (void **)&copyAttribute},
  };
  for (size_t index = 0; index < sizeof symbols / sizeof *symbols; index++) {
    *symbols[index].slot = dlsym(symbols[index].library, symbols[index].name);
    if (!*symbols[index].slot) return @(symbols[index].name);
  }
  return nil;
}

static id ask(id target, const char *selector) {
  const SEL name = sel_registerName(selector);
  return [target respondsToSelector:name] ? ((id (*)(id, SEL))objc_msgSend)(target, name) : nil;
}

static id frontApp(int *pid) {
  id app = ask(NSClassFromString(@"AXElement"), "primaryApp");
  const SEL name = sel_registerName("pid");
  *pid = [app respondsToSelector:name] ? ((int (*)(id, SEL))objc_msgSend)(app, name) : 0;
  return app;
}

static BOOL serviceIs(CFTypeRef service, CFStringRef key, id wanted) {
  id value = CFBridgingRelease(copyProperty(service, key));
  return [value isEqual:wanted];
}

// Touches reach the app only with a touchscreen service of its display as their sender. The oldest
// CoreDevice service was made at boot and stays; the others come and go with their clients.
static NSString *selectSender(CFTypeRef client, uint64_t *sender) {
  id display = ask(NSClassFromString(@"CADisplay"), "mainDisplay");
  NSString *uuid = ask(display, "uniqueId");
  if (!uuid) return @"the main display has no identity";
  NSArray *services = CFBridgingRelease(copyServices(client));
  uint64_t coreDevice = 0, other = 0;
  NSUInteger others = 0;
  for (id item in services) {
    CFTypeRef service = (__bridge CFTypeRef)item;
    if (!serviceIs(service, CFSTR("PrimaryUsagePage"), @(kDigitizerPage)) ||
        !serviceIs(service, CFSTR("PrimaryUsage"), @(kTouchScreen)) || !serviceIs(service, CFSTR("displayUUID"), uuid)) continue;
    const uint64_t identity = [(__bridge NSNumber *)getRegistryID(service) unsignedLongLongValue];
    if (!identity) continue;
    if (serviceIs(service, CFSTR("Transport"), @"CoreDevice")) coreDevice = coreDevice ? MIN(coreDevice, identity) : identity;
    else if (!CFBridgingRelease(copyProperty(service, CFSTR("Transport")))) { other = identity; others++; }
  }
  *sender = coreDevice ?: others == 1 ? other : 0;
  return *sender ? nil : [NSString stringWithFormat:@"the main display has no usable touchscreen service (%lu without a transport)", (unsigned long)others];
}

static CFTypeRef createFrame(CGPoint at, uint32_t mask, Boolean touching) {
  const uint64_t time = mach_absolute_time();
  CFTypeRef hand = createHandEvent(NULL, time, kHand, 0, 0, mask, 0, at.x, at.y, 0, 0, 0, touching, touching, 0);
  CFTypeRef finger = createFingerEvent(NULL, time, 1, kFinger, mask, at.x, at.y, 0, touching ? 0.5 : 0, 0, touching, touching, 0);
  if (hand && finger) {
    setInteger(hand, kFieldDisplayIntegrated, 1);
    setFloat(finger, kFieldMajorRadius, 0.04);
    setFloat(finger, kFieldMinorRadius, 0.04);
    appendEvent(hand, finger, 0);
    setSender(hand, touchscreen);
  }
  if (finger) CFRelease(finger);
  if (hand && !finger) CFRelease(hand);
  return finger ? hand : NULL;
}

static void *watchHost(void *unused) {
  char byte;
  ssize_t count;
  while ((count = read(STDIN_FILENO, &byte, 1)) > 0 || (count < 0 && errno == EINTR)) {}
  atomic_store(&shared.stop, true);
  return unused;
}
static void onSignal(int signal) {
  (void)signal;
  atomic_store(&shared.stop, true);
}

// backboardd reports each delivery of a touch, with the process that got it.
@interface DeliveryObserver : NSObject
@end
@implementation DeliveryObserver
- (void)touchDeliveryDidObserveOccurrence:(id)occurrence {
  atomic_store(&shared.receiver, ((int (*)(id, SEL))objc_msgSend)(occurrence, sel_registerName("pid")));
  atomic_store(&shared.receiptAt, nowMs());
  atomic_fetch_add(&shared.receipts, 1);
}
- (void)touchUpOccuredForIdentifier:(unsigned)identifier detached:(BOOL)detached context:(unsigned)context pid:(int)pid {
  (void)identifier, (void)detached, (void)context, (void)pid;
  atomic_store(&shared.lifted, true);
}
@end

static BOOL observeDelivery(void) {
  static DeliveryObserver *observer;
  id service = ask(NSClassFromString(@"BKSTouchDeliveryObservationService"), "sharedInstance");
  const SEL add = sel_registerName("addObserver:forOccurrenceKinds:");
  if (![service respondsToSelector:add]) return NO;
  observer = [DeliveryObserver new];
  @try {
    ((void (*)(id, SEL, id, id))objc_msgSend)(service, add, observer, @[@0, @1, @2, @3, @4, @5]);
    return YES;
  } @catch (NSException *exception) {
    return NO;
  }
}

// The guard. It reports that it is ready, learns of the touch-down, and hears when the contact ended.
typedef struct {
  uint64_t sender;
  double x, y, limitMs;
} GuardOrder;

static int guardContact(int link) {
  setsid();
  signal(SIGTERM, SIG_IGN), signal(SIGINT, SIG_IGN), signal(SIGHUP, SIG_IGN);
  CFTypeRef client = resolveFunctions() ? NULL : createClient(NULL);
  if (!client || write(link, "r", 1) != 1) return 1;
  GuardOrder order;
  if (recv(link, &order, sizeof order, MSG_WAITALL) != sizeof order) return 0;
  touchscreen = order.sender;
  CFTypeRef cancel = createFrame(CGPointMake(order.x, order.y), kRange | kTouch | kCancel, false);
  if (!cancel || write(link, "a", 1) != 1) return 1;
  struct pollfd wait = {.fd = link, .events = POLLIN};
  char ended = 0;
  int ready;
  while ((ready = poll(&wait, 1, (int)order.limitMs)) < 0 && errno == EINTR) {}
  if (ready > 0 && recv(link, &ended, 1, 0) == 1) return 0;
  // The process that sends the contact died, or it hangs and must not go on.
  if (ready == 0) kill(getppid(), SIGKILL);
  setTimeStamp(cancel, mach_absolute_time());
  dispatchEvent(client, cancel);
  usleep(100000);
  return 0;
}

static int startGuard(void) {
  int link[2];
  char path[PATH_MAX];
  uint32_t length = sizeof path;
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, link) || _NSGetExecutablePath(path, &length)) return -1;
  fcntl(link[0], F_SETFD, FD_CLOEXEC);
  const struct timeval limit = {.tv_sec = 5};
  setsockopt(link[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  posix_spawn_file_actions_t files;
  posix_spawn_file_actions_init(&files);
  // The guard outlives this process, so it must not hold the pipes that the host reads.
  for (int fd = 0; fd < 3; fd++) posix_spawn_file_actions_addopen(&files, fd, "/dev/null", O_RDWR, 0);
  posix_spawn_file_actions_adddup2(&files, link[1], 3);
  extern char **environ;
  pid_t pid;
  const int error = posix_spawn(&pid, path, &files, NULL, (char *[]){path, "guard", NULL}, environ);
  posix_spawn_file_actions_destroy(&files);
  close(link[1]);
  return error ? -1 : link[0];
}
static BOOL hears(int link, char wanted) {
  char byte = 0;
  return recv(link, &byte, 1, 0) == 1 && byte == wanted;
}

// Asks the app for one attribute at a time. UIKit answers on the app's main thread, so the answer shows
// that this thread ran after the question. It does not show that the app handled a touch.
static void *watchApp(void *element) {
  while (true) {
    const double asked = nowMs();
    atomic_store(&shared.askedAt, asked);
    CFTypeRef value = NULL;
    const int error = copyAttribute(element, 5004, &value);
    const double answered = nowMs();
    if (value) CFRelease(value);
    atomic_store(&shared.askedAt, -1);
    if (error == 0) {
      atomic_fetch_add(&shared.answers, 1);
      atomic_store(&shared.answer[0], asked);
      atomic_store(&shared.answer[1], answered);
      atomic_fetch_add(&shared.answers, 1);
    }
    usleep(3000);
  }
  return NULL;
}
static void *watchOwner(void *unused) {
  while (true) {
    @autoreleasepool {
      int pid = 0;
      frontApp(&pid);
      atomic_store(&shared.owner, pid);
    }
    usleep(kOwnerIntervalMs * 1000);
  }
  return unused;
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

static void start(void *(*body)(void *), void *argument) {
  pthread_attr_t attributes;
  pthread_attr_init(&attributes);
  pthread_attr_set_qos_class_np(&attributes, QOS_CLASS_USER_INTERACTIVE, 0);
  pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
  pthread_t thread;
  pthread_create(&thread, &attributes, body, argument);
  pthread_attr_destroy(&attributes);
}

typedef struct {
  NSString *delivery;
  Failure failure;
  double downAt, upAt, startMs, tailMs, promptMs, receiptMs, maxLateMs;
  unsigned moves, late;
} Outcome;

static Outcome perform(CFTypeRef client, const ContactPoint *points, size_t count, BOOL settled, CGSize screen, int owner, int guard) {
  Outcome outcome = {.delivery = @"none"};
  const ContactPoint from = points[0], to = points[count - 1];
  const double distance = hypot(to.x - from.x, to.y - from.y);
  unsigned seen = 0;
  double asked = 0, answered = 0;
  if (settled) {
    const double limit = nowMs() + kStartLimitMs;
    // The first answer also pays for the connection, so the second one is the measure.
    for (int answers = 0; answers < 2; waitUntil(nowMs() + 1)) {
      if (takeAnswer(&seen, &asked, &answered)) answers++;
      else if (nowMs() > limit || atomic_load(&shared.stop)) break;
    }
    if (seen < 4) {
      outcome.failure = fail(@"app-unresponsive", @"the app in front did not answer before the scroll; nothing was sent");
      return outcome;
    }
    outcome.promptMs = contactPromptLimit(answered - asked);
  }
  CGPoint (^place)(double, double) = ^(double x, double y) { return CGPointMake(x / screen.width, y / screen.height); };
  const GuardOrder order = {touchscreen, from.x / screen.width, from.y / screen.height,
                            to.ms + (settled ? kStartLimitMs + kSettleLimitMs : 0) + kGuardMarginMs};
  const BOOL guarded = write(guard, &order, sizeof order) == sizeof order && hears(guard, 'a');
  CFTypeRef cancel = createFrame(place(from.x, from.y), kRange | kTouch | kCancel, false);
  CFTypeRef down = createFrame(place(from.x, from.y), kRange | kTouch | kPosition, true);
  if (!guarded || !cancel || !down || atomic_load(&shared.stop) || atomic_load(&shared.owner) != owner) {
    outcome.failure = !guarded || !cancel || !down ? fail(@"unavailable", @"the contact could not be prepared; nothing was sent")
      : atomic_load(&shared.stop) ? fail(@"stopped", @"the host stopped the contact; nothing was sent")
                                  : fail(@"foreground-changed", @"another app came to the front; nothing was sent");
    if (cancel) CFRelease(cancel);
    if (down) CFRelease(down);
    return outcome;
  }

  atomic_store(&shared.receipts, 0);
  atomic_store(&shared.lifted, false);
  const double began = outcome.downAt = nowMs();
  dispatchEvent(client, down);
  CFRelease(down);
  outcome.delivery = @"cancelled";
  double travelAt = -1, travelEnded = -1, planned = 0;
  SettleGate gate = {0};
  ContactPoint at = from;
  BOOL lifts = NO;
  while (!lifts && !outcome.failure.reason) {
    planned += kFrameMs;
    if (!settled) planned = fmin(planned, to.ms - from.ms);
    waitUntil(began + planned);
    const double now = nowMs(), late = now - began - planned;
    outcome.maxLateMs = fmax(outcome.maxLateMs, late);
    if (late > kStallLimitMs) {
      outcome.failure = fail(@"host-stalled", @"the host held the contact up; it was cancelled");
      break;
    }
    // A missed frame is not made up for: that would send a burst of moves.
    planned = fmax(planned, floor((now - began) / kFrameMs) * kFrameMs);
    ContactPoint next = at;
    if (!settled) {
      next = contactPointAt(points, count, from.ms + now - began);
      lifts = now - began >= to.ms - from.ms;
    } else {
      double along = contactEdge(distance);
      if (travelAt >= 0 && travelEnded < 0) {
        along = contactTravel(distance, to.ms - from.ms, now - travelAt);
        if (now - travelAt >= to.ms - from.ms) {
          travelEnded = now;
          gate = settleGate(outcome.promptMs, now);
        }
      } else if (travelEnded >= 0) {
        along = contactCreep(distance, now - travelEnded);
      }
      next.x = from.x + (to.x - from.x) * along / distance;
      next.y = from.y + (to.y - from.y) * along / distance;
    }
    if (next.x != at.x || next.y != at.y) {
      CFTypeRef move = createFrame(place(next.x, next.y), kPosition, true);
      if (!move) {
        outcome.failure = fail(@"unavailable", @"a move could not be created; the contact was cancelled");
        break;
      }
      dispatchEvent(client, move);
      CFRelease(move);
      outcome.moves++;
      at = next;
    }

    if (settled && takeAnswer(&seen, &asked, &answered)) {
      if (travelAt < 0) {
        if (asked >= began + kShownMs) travelAt = nowMs();
      } else if (travelEnded >= 0) {
        settleAnswer(&gate, asked, answered);
      }
    }
    if (settled) lifts = travelEnded >= 0 && settleMayLift(&gate, atomic_load(&shared.askedAt), nowMs());

    const double sinceDown = nowMs() - began;
    if (!outcome.receiptMs && atomic_load(&shared.receipts)) outcome.receiptMs = atomic_load(&shared.receiptAt) - began;
    if (atomic_load(&shared.stop)) {
      outcome.failure = fail(@"stopped", @"the host stopped the contact; it was cancelled");
    } else if (atomic_load(&shared.owner) != owner) {
      outcome.failure = fail(@"foreground-changed", @"another app came to the front; the contact was cancelled");
    } else if (!outcome.receiptMs && sinceDown > kReceiptLimitMs) {
      outcome.failure = fail(@"input-lost", @"the simulator gave the touch to no app; the contact was cancelled");
    } else if (settled && travelAt < 0 && sinceDown > kStartLimitMs) {
      outcome.failure = fail(@"app-unresponsive", @"the app did not answer after the touch-down; the contact was cancelled");
    } else if (settled && !lifts && travelEnded >= 0 && nowMs() - travelEnded > kSettleLimitMs) {
      outcome.failure = fail(@"app-unresponsive", @"the app did not keep up with the scroll; the contact was cancelled, and the content may have moved");
    }
  }

  CFTypeRef lift = outcome.failure.reason ? NULL : createFrame(place(at.x, at.y), kRange | kTouch, false);
  if (!lift && !outcome.failure.reason) outcome.failure = fail(@"unavailable", @"the lift could not be created; the contact was cancelled");
  setTimeStamp(cancel, mach_absolute_time());
  const double ended = outcome.upAt = nowMs();
  dispatchEvent(client, lift ?: cancel);
  if (lift) CFRelease(lift);
  CFRelease(cancel);
  write(guard, "e", 1);
  while (!atomic_load(&shared.lifted) && nowMs() - ended < kReceiptLimitMs) waitUntil(nowMs() + 1);
  const BOOL confirmed = atomic_load(&shared.receipts) && atomic_load(&shared.lifted);
  if (!outcome.failure.reason) {
    outcome.delivery = confirmed ? @"complete" : @"unconfirmed";
    if (!confirmed) outcome.failure = fail(@"input-lost", @"the simulator did not confirm the touch; it may have acted");
  } else if (!confirmed) {
    outcome.delivery = @"unconfirmed";
  }
  if (travelAt >= 0) outcome.startMs = travelAt - began;
  if (travelEnded >= 0) outcome.tailMs = ended - travelEnded;
  outcome.late = gate.late;
  return outcome;
}

static NSData *readLine(void) {
  NSMutableData *line = [NSMutableData data];
  char byte;
  while (line.length < 1 << 20 && read(STDIN_FILENO, &byte, 1) == 1) {
    if (byte == '\n') return line;
    [line appendBytes:&byte length:1];
  }
  return nil;
}

static ContactPoint *parsePlan(NSDictionary *plan, CGSize screen, size_t *count) {
  NSArray *rows = [plan isKindOfClass:NSDictionary.class] ? plan[@"points"] : nil;
  if (![rows isKindOfClass:NSArray.class] || rows.count < 2 || rows.count > kMaxPoints) return NULL;
  ContactPoint *points = calloc(rows.count, sizeof *points);
  for (NSUInteger index = 0; index < rows.count; index++) {
    NSArray *row = rows[index];
    BOOL valid = [row isKindOfClass:NSArray.class] && row.count == 3;
    for (id value in valid ? row : @[]) valid = valid && [value isKindOfClass:NSNumber.class];
    if (valid) points[index] = (ContactPoint){[row[0] doubleValue], [row[1] doubleValue], [row[2] doubleValue]};
    const ContactPoint point = points[index];
    valid = valid && point.x >= 0 && point.y >= 0 && point.x < screen.width && point.y < screen.height &&
      (index ? point.ms >= points[index - 1].ms : point.ms == 0) && point.ms <= kMaxDurationMs;
    if (!valid) {
      free(points);
      return NULL;
    }
  }
  *count = rows.count;
  const ContactPoint last = points[*count - 1];
  const BOOL still = last.x == points[0].x && last.y == points[0].y;
  if (last.ms <= 0 || ([plan[@"settled"] boolValue] && still)) {
    free(points);
    return NULL;
  }
  return points;
}

static Outcome run(void) {
  Outcome outcome = {.delivery = @"none"};
  const int guard = startGuard();
  NSString *missing = guard < 0 ? @"a guard process" : resolveFunctions();
  if (missing) {
    outcome.failure = fail(@"unavailable", [NSString stringWithFormat:@"this simulator runtime lacks %@", missing]);
    return outcome;
  }
  NSDictionary *environment = NSProcessInfo.processInfo.environment;
  const double scale = [environment[@"SIMULATOR_MAINSCREEN_SCALE"] doubleValue];
  const CGSize screen = CGSizeMake([environment[@"SIMULATOR_MAINSCREEN_WIDTH"] doubleValue] / scale,
                                   [environment[@"SIMULATOR_MAINSCREEN_HEIGHT"] doubleValue] / scale);
  if (!(screen.width > 0 && screen.height > 0 && isfinite(screen.width))) {
    outcome.failure = fail(@"unavailable", @"the simulator names no screen size");
    return outcome;
  }
  NSData *line = readLine();
  NSDictionary *plan = line ? [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL] : nil;
  size_t count = 0;
  ContactPoint *points = parsePlan(plan, screen, &count);
  if (!points) {
    outcome.failure = fail(@"invalid-plan", [NSString stringWithFormat:@"a contact needs 2 or more points on the %gx%g screen, with rising times from 0", screen.width, screen.height]);
    return outcome;
  }
  start(watchHost, NULL);
  CFTypeRef client = createClient(NULL);
  uint64_t sender = 0;
  NSString *noSender = client ? selectSender(client, &sender) : @"the simulator has no event system";
  int owner = 0;
  id app = frontApp(&owner);
  CFTypeRef element = NULL;
  id wrapper = ask(app, "uiElement");
  const SEL raw = sel_registerName("axElement");
  if ([wrapper respondsToSelector:raw]) element = ((CFTypeRef (*)(id, SEL))objc_msgSend)(wrapper, raw);
  if (noSender || !element || owner <= 0) {
    outcome.failure = fail(@"unavailable", noSender ?: @"the simulator names no app in front");
    free(points);
    return outcome;
  }
  touchscreen = sender;
  atomic_store(&shared.owner, owner);
  atomic_store(&shared.askedAt, -1);
  if (!observeDelivery() || !hears(guard, 'r')) {
    outcome.failure = fail(@"unavailable", @"touch delivery cannot be observed or guarded; nothing was sent");
    free(points);
    return outcome;
  }
  start(watchOwner, NULL);
  if ([plan[@"settled"] boolValue]) start(watchApp, (void *)CFRetain(element));
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
  outcome = perform(client, points, count, [plan[@"settled"] boolValue], screen, owner, guard);
  free(points);
  return outcome;
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc == 2 && !strcmp(argv[1], "guard")) return guardContact(3);
    struct sigaction action = {.sa_handler = onSignal};
    for (int index = 0; index < 3; index++) sigaction((int[]){SIGTERM, SIGINT, SIGHUP}[index], &action, NULL);
    signal(SIGPIPE, SIG_IGN);
    const Outcome outcome = run();
    NSMutableDictionary *report = [@{
      @"ok": outcome.failure.reason ? @NO : @YES, @"delivery": outcome.delivery, @"owner": @(atomic_load(&shared.owner)),
      @"downMs": @(outcome.downAt), @"fingerMs": @(outcome.upAt - outcome.downAt), @"startMs": @(outcome.startMs),
      @"tailMs": @(outcome.tailMs), @"promptMs": @(outcome.promptMs), @"receiptMs": @(outcome.receiptMs), @"receiver": @(atomic_load(&shared.receiver)),
      @"maxLateMs": @(outcome.maxLateMs), @"moves": @(outcome.moves), @"lateAnswers": @(outcome.late),
    } mutableCopy];
    report[@"reason"] = outcome.failure.reason;
    report[@"message"] = outcome.failure.message;
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:report options:0 error:NULL] mutableCopy];
    [line appendBytes:"\n" length:1];
    fwrite(line.bytes, 1, line.length, stdout);
    fflush(stdout);
    _exit(outcome.failure.reason ? 1 : 0);
  }
}
