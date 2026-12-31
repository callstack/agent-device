#import "SnapshotBridgeRuntime.h"

#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

@interface BridgeRuntime (NativeAxHitTest)
- (BOOL)verifyScrolledPage:(NSDictionary *)remote host:(CGRect)host pid:(pid_t)pid;
/// The accessibility element at a screen point, while `pid` stays the primary foreground owner. `hit`
/// is null when no element is there. `hit.pid` names the process that owns the element.
- (NSDictionary *)hitTestForProcess:(pid_t)pid
                              point:(CGPoint)point
                      maxDurationMs:(NSUInteger)maxDurationMs
                          requestId:(NSString *)requestId
                         generation:(NSString *)generation;
@end

NS_ASSUME_NONNULL_END
