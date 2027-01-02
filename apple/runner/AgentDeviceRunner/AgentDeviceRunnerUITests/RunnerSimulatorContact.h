#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <TargetConditionals.h>
#import <mach/mach_time.h>
#import "RunnerSimulatorHIDSender.h"

// Simulator HID dispatch from inside the simulator: a tap, controlled scroll or edge swipe,
// from its reserved terminal event to touch-up, and keyboard key presses. Every declaration here has
// internal linkage, so the runner exports none of it; RunnerSimulatorHIDSender.m,
// RunnerSimulatorTouch.m, RunnerSimulatorKeyboard.m, and their unit tests each compile their own copy.

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

#import "SimulatorHID.h"

NS_ASSUME_NONNULL_BEGIN

static const uint32_t RunnerDigitizerSwipeLocked = 1u << 18;
static const uint32_t RunnerDigitizerSwipeUp = 1u << 24;
static const uint32_t RunnerDigitizerSwipeDown = 1u << 25;
static const uint32_t RunnerDigitizerSwipeLeft = 1u << 26;
static const uint32_t RunnerDigitizerSwipeRight = 1u << 27;

static const double RunnerFrameIntervalMs = 16.0;

// One retained hand event with its finger, or NULL when either could not be created.
static inline RunnerHIDEventRef _Nullable RunnerCreateFrame(
  const RunnerHIDFunctions *functions,
  uint64_t sender,
  CGPoint normalized,
  uint32_t mask,
  Boolean touching
) {
  return SimulatorCreateHandFrame(functions, sender, &normalized, 1, mask, touching);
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
    [NSString stringWithFormat:@"display %lu", (unsigned long)displayID], displayUUID, NO, sender, selection);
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
    nil, NO, sender, selection);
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
