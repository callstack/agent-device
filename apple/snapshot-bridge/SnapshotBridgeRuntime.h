#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

#define SNAPSHOT_BRIDGE_PROTOCOL_VERSION 1
#define SNAPSHOT_BRIDGE_SOURCE_VERSION @"agent-device-simulator-ax-v1.11.0"

NS_ASSUME_NONNULL_BEGIN

extern NSString *const kProtocolVersionKey;
extern NSString *const kSourceVersionKey;
extern NSString *const kRequestIdKey;
extern NSString *const kSourceVersion;
extern const NSUInteger kProtocolVersion;
extern const uint32_t kMaximumFrameBytes;
extern const NSUInteger kMaximumDepth;
extern const NSUInteger kMaximumNodes;
extern const NSUInteger kMaximumDurationMs;

NSDictionary *failureResponse(NSString *requestId,
                              NSString *kind,
                              NSString *code,
                              NSString *message);

/// The bounds of one tree read, and whether it must prove the target's window fills the screen.
typedef struct {
  NSUInteger maxDepth;
  NSUInteger maxNodes;
  NSUInteger nativeLevelsHint;
  NSUInteger maxDurationMs;
  BOOL requireFullScreenWindow;
} SnapshotBridgeRead;

/// One built-in panel, measured now: its portrait size in points and whether its backlight is on.
/// `turned` is read only for the secondary panel that the app fills.
@interface SnapshotBridgePanel : NSObject
@property(nonatomic) unsigned displayId;
@property(nonatomic) CGSize points;
@property(nonatomic) BOOL primary;
@property(nonatomic) BOOL lit;
@property(nonatomic) BOOL turned;
@property(nonatomic, strong, nullable) id display;
@end

@interface BridgeRuntime : NSObject
- (nullable instancetype)initWithError:(NSString *_Nullable *_Nullable)error;
- (NSDictionary *)hitTestForProcess:(pid_t)pid
                              point:(CGPoint)point
                      maxDurationMs:(NSUInteger)maxDurationMs
                          requestId:(NSString *)requestId;
- (nullable NSDictionary *)snapshotForProcess:(pid_t)pid
                                         read:(SnapshotBridgeRead)read
                                    requestId:(NSString *)requestId
                                   generation:(NSString *)generation
                                        error:(NSDictionary *_Nullable *_Nonnull)error;
/// The primary foreground accessibility owner's pid, and its window geometry: `fullScreen`,
/// `windowed`, or `unknown` when the runtime reports no usable frame.
- (NSDictionary *)foregroundOwnerForRequestId:(NSString *)requestId;
/// Every built-in panel, or nil when the runtime cannot measure one of them.
- (nullable NSArray<SnapshotBridgePanel *> *)builtInPanels;
/// Whether `panel` shows content turned through a quarter now. An unknown orientation is not a turn.
- (BOOL)contentIsTurnedOnPanel:(SnapshotBridgePanel *)panel;
@end

BridgeRuntime *_Nullable sharedRuntime(NSString *_Nullable *_Nullable error);

/// The process start time, as seconds and microseconds since the epoch, or nil when `pid` names no
/// live process: an exited process waiting to be reaped presents nothing. With the pid it names one process for its whole life, so a relaunch is a new process even
/// when the kernel reuses the pid.
NSString *_Nullable SnapshotBridgeProcessStartTime(pid_t pid);

NS_ASSUME_NONNULL_END
