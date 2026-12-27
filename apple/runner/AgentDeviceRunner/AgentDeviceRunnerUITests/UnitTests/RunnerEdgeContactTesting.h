#import <Foundation/Foundation.h>
#import <TargetConditionals.h>

NS_ASSUME_NONNULL_BEGIN

#if TARGET_OS_IOS && TARGET_OS_SIMULATOR

/// Runs `RunnerDispatchMovingContact` on a 48 ms path whose HID event constructors fail from the
/// `failingFrame`th hand event on: 0 is the reserved cancel, 1 touch-down, 2 to 4 the moves, 5 the
/// touch-up, and -1 never. Returns each dispatched event in order as `mask`, `touching`, and
/// `restamped` (whether its timestamp was set after it was built). `touchDown` reports what the
/// contact told its caller about the touch-down.
FOUNDATION_EXPORT NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerEdgeContactDispatches(
  NSInteger failingFrame,
  NSString * _Nullable * _Nullable failure,
  BOOL *touchDown
);

/// Runs `RunnerDispatchTapContact`, with its fixed 50 ms hold, whose HID event constructors fail from the
/// `failingFrame`th hand event on: 0 is the reserved cancel, 1 touch-down, 2 the touch-up, and -1
/// never. Returns the dispatched events as `RunnerEdgeContactDispatches` does.
FOUNDATION_EXPORT NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerTapContactDispatches(
  NSInteger failingFrame,
  NSString * _Nullable * _Nullable failure,
  BOOL *touchDown
);

/// Runs one tap contact, then a second that `continuesSeries` or not, and returns the milliseconds
/// from the first tap's touch-up dispatch to the second tap's touch-down dispatch, or -1 when either
/// tap did not dispatch both events.
FOUNDATION_EXPORT double RunnerBackToBackTapContactGapMs(BOOL continuesSeries);

/// Runs one tap contact, then a series tap whose activation deadline is `deadlineMs` after the
/// first tap lifted. Returns the second tap's dispatched events; `missedDeadline` and `touchDown`
/// report what it told its caller.
FOUNDATION_EXPORT NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerSeriesTapContactDispatchesBeforeDeadline(
  double deadlineMs,
  BOOL *missedDeadline,
  BOOL *touchDown
);

/// Runs the touchscreen sender selection over fake HID services. Each service is a dictionary of
/// its properties (`PrimaryUsagePage`, `PrimaryUsage`, `Transport`, `displayUUID`) plus
/// `registryID`; an absent key is a missing property. Returns the failure, or nil with `sender` set
/// and `selection` describing the chosen service.
FOUNDATION_EXPORT NSString * _Nullable RunnerTouchscreenSelection(
  NSArray<NSDictionary<NSString *, id> *> *services,
  NSString * _Nullable displayUUID,
  uint64_t *sender,
  NSString * _Nullable * _Nullable selection
);

/// Runs the keyboard sender selection over fake HID services, described as for
/// `RunnerTouchscreenSelection`.
FOUNDATION_EXPORT NSString * _Nullable RunnerKeyboardSelection(
  NSArray<NSDictionary<NSString *, id> *> *services,
  uint64_t *sender,
  NSString * _Nullable * _Nullable selection
);

/// Runs `RunnerDispatchKeyEvents` on one Delete press with keyboard event constructors that fail
/// from the `failingEvent`th event on, -1 never. Returns each dispatched event in order as `usage`,
/// `down`, and `sender`.
FOUNDATION_EXPORT NSArray<NSDictionary<NSString *, NSNumber *> *> *RunnerDeleteKeyDispatches(
  NSInteger failingEvent,
  NSString * _Nullable * _Nullable failure
);

#endif

NS_ASSUME_NONNULL_END
