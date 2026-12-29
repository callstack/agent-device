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

typedef NS_OPTIONS(NSUInteger, AgentDeviceOverflowProbeFlags) {
  AgentDeviceOverflowProbeFlagScrollContainer = 1 << 0,
  AgentDeviceOverflowProbeFlagScrollIndicator = 1 << 1,
  AgentDeviceOverflowProbeFlagWebView = 1 << 2,
  AgentDeviceOverflowProbeFlagInteractive = 1 << 3,
  AgentDeviceOverflowProbeFlagNamed = 1 << 4,
};

typedef struct {
  NSUInteger depth;
  CGRect frame;
  CGPoint pointOffset;
  AgentDeviceOverflowProbeFlags flags;
} AgentDeviceOverflowProbeNode;

typedef struct {
  NSUInteger nodeIndex;
  NSUInteger scrollerIndex;
} AgentDeviceOverflowProbeCandidate;

static const NSUInteger kAgentDeviceMaxOverflowProbesTotal = 8;
static const NSUInteger kAgentDeviceMaxOverflowMissesPerScroller = 2;
static const NSTimeInterval kAgentDeviceOverflowProbeBudgetSeconds = 0.25;

static inline BOOL AgentDeviceOverflowRectIsFinite(CGRect rect)
{
  if (CGRectIsNull(rect) || CGRectIsEmpty(rect) || CGRectIsInfinite(rect)) return NO;
  return isfinite(rect.origin.x) && isfinite(rect.origin.y) &&
      isfinite(rect.size.width) && isfinite(rect.size.height);
}

static inline BOOL AgentDeviceOverflowRectContainsRect(CGRect outer, CGRect inner)
{
  const CGFloat eps = 0.5;
  return CGRectGetMinX(inner) >= CGRectGetMinX(outer) - eps &&
      CGRectGetMinY(inner) >= CGRectGetMinY(outer) - eps &&
      CGRectGetMaxX(inner) <= CGRectGetMaxX(outer) + eps &&
      CGRectGetMaxY(inner) <= CGRectGetMaxY(outer) + eps;
}

/// One shared selector for overflow visible-point probing across the Simulator bridge and the
/// XCTest runner. Produces candidates in round-robin order across scroll containers so every
/// scroll container gets one probe before any gets a second.
static inline NSArray<NSValue *> *AgentDeviceSelectOverflowProbeCandidates(
    const AgentDeviceOverflowProbeNode *nodes,
    NSUInteger count,
    CGRect screen)
{
  if (!nodes || count == 0 || !AgentDeviceOverflowRectIsFinite(screen)) return @[];

  NSMutableArray<NSNumber *> *scrollerNodeIndexes = [NSMutableArray array];
  NSMutableArray<NSMutableArray<NSNumber *> *> *highByScroller = [NSMutableArray array];
  NSMutableArray<NSMutableArray<NSNumber *> *> *midByScroller = [NSMutableArray array];
  NSMutableArray<NSMutableArray<NSNumber *> *> *lowByScroller = [NSMutableArray array];

  NSMutableArray<NSNumber *> *openNodeIndexes = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openSlots = [NSMutableArray array];
  NSMutableArray<NSNumber *> *openSkips = [NSMutableArray array];
  NSMutableArray<NSMutableArray<NSNumber *> *> *openMarked = [NSMutableArray array];

  for (NSUInteger at = 0; at < count; at++) {
    const AgentDeviceOverflowProbeNode item = nodes[at];
    while (openNodeIndexes.count > 0 &&
           nodes[openNodeIndexes.lastObject.unsignedIntegerValue].depth >= item.depth) {
      [openNodeIndexes removeLastObject];
      [openSlots removeLastObject];
      [openSkips removeLastObject];
      [openMarked removeLastObject];
    }

    BOOL hasFrame = AgentDeviceOverflowRectIsFinite(item.frame);
    BOOL skip = (openSkips.count > 0 && openSkips.lastObject.boolValue) ||
        ((item.flags & AgentDeviceOverflowProbeFlagWebView) != 0);
    BOOL indicator = (item.flags & AgentDeviceOverflowProbeFlagScrollIndicator) != 0;
    CGRect onScreen = hasFrame ? CGRectIntersection(item.frame, screen) : CGRectNull;
    BOOL onScreenValid = !CGRectIsNull(onScreen) && !CGRectIsEmpty(onScreen);
    NSMutableArray<NSNumber *> *marked = [NSMutableArray array];

    if (!skip && !indicator && onScreenValid && openNodeIndexes.count > 0) {
      BOOL interactive = (item.flags & AgentDeviceOverflowProbeFlagInteractive) != 0;
      BOOL named = (item.flags & AgentDeviceOverflowProbeFlagNamed) != 0;
      for (NSUInteger i = 0; i < openSlots.count; i++) {
        NSInteger slotValue = openSlots[i].integerValue;
        if (slotValue < 0) continue;
        NSUInteger slot = (NSUInteger)slotValue;
        CGRect scrollerFrame = nodes[scrollerNodeIndexes[slot].unsignedIntegerValue].frame;
        if (AgentDeviceOverflowRectContainsRect(scrollerFrame, onScreen)) continue;
        NSNumber *slotNumber = @(slot);
        BOOL covered = NO;
        for (NSArray<NSNumber *> *ancMarked in openMarked) {
          if ([ancMarked containsObject:slotNumber]) {
            covered = YES;
            break;
          }
        }
        if (covered) continue;
        if (interactive) {
          [highByScroller[slot] addObject:@(at)];
          if (!CGRectIntersectsRect(scrollerFrame, onScreen)) [marked addObject:slotNumber];
        } else if (named) {
          [midByScroller[slot] addObject:@(at)];
        } else {
          [lowByScroller[slot] addObject:@(at)];
        }
      }
    }

    BOOL isScroller = !skip && hasFrame && onScreenValid &&
        ((item.flags & AgentDeviceOverflowProbeFlagScrollContainer) != 0);
    NSInteger pushedSlot = -1;
    if (isScroller) {
      pushedSlot = (NSInteger)scrollerNodeIndexes.count;
      [scrollerNodeIndexes addObject:@(at)];
      [highByScroller addObject:[NSMutableArray array]];
      [midByScroller addObject:[NSMutableArray array]];
      [lowByScroller addObject:[NSMutableArray array]];
    }
    [openNodeIndexes addObject:@(at)];
    [openSlots addObject:@(pushedSlot)];
    [openSkips addObject:@(skip)];
    [openMarked addObject:marked];
  }

  NSMutableArray<NSArray<NSNumber *> *> *orderedByScroller = [NSMutableArray arrayWithCapacity:scrollerNodeIndexes.count];
  NSUInteger maxLen = 0;
  for (NSUInteger s = 0; s < scrollerNodeIndexes.count; s++) {
    NSMutableArray<NSNumber *> *merged = [NSMutableArray array];
    [merged addObjectsFromArray:highByScroller[s]];
    [merged addObjectsFromArray:midByScroller[s]];
    [merged addObjectsFromArray:lowByScroller[s]];
    [orderedByScroller addObject:merged];
    if (merged.count > maxLen) maxLen = merged.count;
  }

  NSMutableArray<NSValue *> *result = [NSMutableArray array];
  for (NSUInteger round = 0; round < maxLen; round++) {
    for (NSUInteger s = 0; s < orderedByScroller.count; s++) {
      NSArray<NSNumber *> *list = orderedByScroller[s];
      if (round >= list.count) continue;
      AgentDeviceOverflowProbeCandidate candidate = {
        .nodeIndex = list[round].unsignedIntegerValue,
        .scrollerIndex = scrollerNodeIndexes[s].unsignedIntegerValue,
      };
      [result addObject:[NSValue valueWithBytes:&candidate objCType:@encode(AgentDeviceOverflowProbeCandidate)]];
    }
  }
  return result;
}

/// Runs the shared bounded round-robin overflow probe loop across `nodes`, counting only AX reads
/// that were actually sent and returning proven screen visible points keyed by preorder node index.
static inline NSDictionary<NSNumber *, NSValue *> *AgentDeviceProbeOverflowVisiblePoints(
    const AgentDeviceOverflowProbeNode *nodes,
    NSUInteger count,
    CGRect screen,
    CFAbsoluteTime deadline,
    BOOL (^hasElement)(NSUInteger nodeIndex),
    BOOL (^readVisiblePoint)(NSUInteger nodeIndex, CGPoint *outPoint, BOOL *timedOut))
{
  if (!nodes || count == 0 || !AgentDeviceOverflowRectIsFinite(screen) ||
      CFAbsoluteTimeGetCurrent() >= deadline) {
    return @{};
  }
  NSArray<NSValue *> *candidates = AgentDeviceSelectOverflowProbeCandidates(nodes, count, screen);
  if (candidates.count == 0) return @{};

  NSMutableDictionary<NSNumber *, NSValue *> *proven = [NSMutableDictionary dictionary];
  NSMutableDictionary<NSNumber *, NSNumber *> *missesByScroller = [NSMutableDictionary dictionary];
  NSMutableDictionary<NSNumber *, NSValue *> *probedPoints = [NSMutableDictionary dictionary];
  NSUInteger readsSent = 0;

  for (NSValue *entry in candidates) {
    if (readsSent >= kAgentDeviceMaxOverflowProbesTotal || CFAbsoluteTimeGetCurrent() >= deadline) {
      break;
    }
    AgentDeviceOverflowProbeCandidate candidate = {0, 0};
    [entry getValue:&candidate];
    NSNumber *scrollerKey = @(candidate.scrollerIndex);
    NSUInteger misses = missesByScroller[scrollerKey].unsignedIntegerValue;
    if (misses >= kAgentDeviceMaxOverflowMissesPerScroller) continue;

    CGRect candidateFrame = nodes[candidate.nodeIndex].frame;
    CGRect scrollerFrame = nodes[candidate.scrollerIndex].frame;
    NSNumber *nodeKey = @(candidate.nodeIndex);
    NSValue *cached = probedPoints[nodeKey];
    CGPoint point = CGPointZero;
    BOOL hasPoint = NO;
    if (cached) {
      [cached getValue:&point];
      hasPoint = isfinite(point.x) && isfinite(point.y);
    } else {
      if (!hasElement(candidate.nodeIndex)) {
        CGPoint missing = CGPointMake(NAN, NAN);
        probedPoints[nodeKey] = [NSValue valueWithBytes:&missing objCType:@encode(CGPoint)];
        continue;
      }
      readsSent += 1;
      BOOL timedOut = NO;
      hasPoint = readVisiblePoint(candidate.nodeIndex, &point, &timedOut);
      if (timedOut) break;
      if (hasPoint && isfinite(point.x) && isfinite(point.y)) {
        CGPoint offset = nodes[candidate.nodeIndex].pointOffset;
        if (!CGRectContainsPoint(candidateFrame, point) && (offset.x != 0 || offset.y != 0)) {
          point = CGPointMake(point.x + offset.x, point.y + offset.y);
        }
      } else {
        hasPoint = NO;
      }
      CGPoint stored = hasPoint ? point : CGPointMake(NAN, NAN);
      probedPoints[nodeKey] = [NSValue valueWithBytes:&stored objCType:@encode(CGPoint)];
    }

    if (hasPoint && CGRectContainsPoint(screen, point) &&
        CGRectContainsPoint(candidateFrame, point) && !CGRectContainsPoint(scrollerFrame, point)) {
      proven[nodeKey] = [NSValue valueWithBytes:&point objCType:@encode(CGPoint)];
    } else {
      missesByScroller[scrollerKey] = @(misses + 1);
    }
  }
  return proven;
}

NS_ASSUME_NONNULL_END
