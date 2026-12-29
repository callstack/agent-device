#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import "SnapshotBridgeRuntime.h"
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

/// Maximum number of parents to examine beyond an unnamed cover.
FOUNDATION_EXPORT const NSUInteger RunnerAXTouchReceiverPastCoverReads;

/// Keys of the `deepExtension` dictionary in the snapshot response, shared with the Swift consumer
/// so the response shape has one spelling.
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotDeepExtensionKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotDeepExtensionCallsKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotDeepExtensionNodesAddedKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotDeepExtensionPendingKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotDeepExtensionMissedKey;

/// When actions are requested, `candidates` counts distinct native references among labelled
/// leaves plus each labelled leaf without a reference. Missing references cannot be grouped
/// and remain unread. `read` counts completed reads, including empty action lists.
/// Every copy of a read element shares its actions, including copies with children.
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotCustomActionsKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotCustomActionsReadKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotCustomActionsCandidatesKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotCustomActionsTruncatedKey;
FOUNDATION_EXPORT NSString *const RunnerAXSnapshotCustomActionsBlockedKey;

@interface RunnerAXSnapshotBridge : NSObject

/// Captures the app's accessibility tree, then chains element-rooted follow-up requests from
/// depth-capped frontier nodes: the AX depth limit is per-request, so re-rooting reaches content
/// the app-rooted request could not. The response gains a `deepExtension` {calls, nodesAdded,
/// pendingFrontiers, missedFrontiers} dictionary when any frontier existed and the call limit
/// allowed extension. Pass 0 to disable extension entirely. `customActionLimit` bounds the
/// per-element custom-action reads; pass 0 to skip them entirely.
+ (NSDictionary<NSString *, id> *)snapshotTreeForApplication:(XCUIApplication *)application
                                                    maxDepth:(NSInteger)maxDepth
                                                    maxNodes:(NSInteger)maxNodes
                                      deepExtensionCallLimit:(NSInteger)deepExtensionCallLimit
                                           customActionLimit:(NSInteger)customActionLimit
                                                    deadline:(nullable NSDate *)deadline;

/// The capture behind `snapshotTreeForApplication:`, for an AX client and target application
/// element that are already resolved. Every request, extension, and custom-action decision happens
/// here; the application entry point only resolves the two identities. A child is omitted only if it has
/// a native element reference and its published content, including descendants, is identical to
/// that of the last kept sibling with the same reference.
+ (NSDictionary<NSString *, id> *)snapshotTreeWithClient:(id)axClient
                                                  target:(id)target
                                                maxDepth:(NSInteger)maxDepth
                                                maxNodes:(NSInteger)maxNodes
                                  deepExtensionCallLimit:(NSInteger)deepExtensionCallLimit
                                       customActionLimit:(NSInteger)customActionLimit
                                                deadline:(nullable NSDate *)deadline;

/// A finished read returns an array, empty if there are no names. An unread element returns nil.
/// Read one element per call. The nested arrays in a bulk snapshot make testmanagerd drop
/// the reply. The per-element XPC message supports these arrays. The runner can read action
/// names but cannot invoke the actions.
+ (nullable NSArray<NSString *> *)customActionNamesForElement:(id)element
                                                    axClient:(id)axClient;

/// Bounds one element's action list (max actions, max name length) and reports whether anything
/// was clipped, so a clipped list is disclosed rather than silently presented as a complete list.
+ (NSArray<NSString *> *)cappedActionNames:(NSArray<NSString *> *)names
                                 truncated:(BOOL *)truncated;

/// Reads dispatched but not yet returned. The AX call cannot be cancelled, so a read that blew its
/// deadline stays counted here until it returns — the state in which further reads are refused
/// rather than queued behind it.
+ (NSInteger)customActionReadsInFlight;

/// Total reads ever dispatched.
+ (NSInteger)customActionReadDispatchCount;

/// Total reads refused by single-flight admission.
+ (NSInteger)customActionReadBlockedCount;

/// The shared AX client (`XCUIDevice.accessibilityInterface`), or nil when the private interface is
/// unavailable.
+ (nullable id)accessibilityClient;

+ (NSInteger)processIdentifierForApplication:(XCUIApplication *)application;

/// Pids of the applications the AX client currently reports as active. Same private accessor the
/// snapshot target match uses; pids only — the client resolves no bundle id for an arbitrary app.
+ (NSArray<NSNumber *> *)activeApplicationProcessIdentifiers;

/// Pid of the accessibility element that testmanagerd hit-tests at a portrait-native screen point, or
/// 0 when the hit test does not answer within one second. Swift calls the typed `processIdentifierOfElement(at:)`.
+ (NSInteger)processIdentifierOfElementAtPoint:(CGPoint)point
  NS_SWIFT_NAME(__processIdentifierOfElement(at:));

/// The element that testmanagerd hit-tests at a portrait-native screen point, then its accessibility
/// ancestors, nearest first. Each entry holds `rect` and, when set, `identifier`, `label`, `automationType`
/// (`XCUIElement.ElementType` raw value), `isElement` (whether it is an accessibility element; absent
/// when unreported), and `isRemote` (when the element belongs to a process other than
/// `appProcessID`). While no remote element has been seen, the walk ends at the first
/// element larger than `targetFrame` that holds it; once a remote element is seen, it keeps
/// walking up through in-process ancestors to the root so host offsets match snapshots. When the
/// element that holds the target has no identifier or label, the walk reads up to
/// `RunnerAXTouchReceiverPastCoverReads` (8) more parents, because the target's own child can
/// overflow it (#5533). That run is best-effort: a failed read or the deadline ends it, and the
/// elements read so far still answer. Call it on the main thread. Nil when the hit test or a read
/// before that run fails, when the walk visits `RunnerAXTouchReceiverMaxElements` (128) elements
/// without ending, or when it does not end within one second. Swift calls the typed
/// `touchReceiverChain(at:targetFrame:appProcessID:)`.
+ (nullable NSArray<NSDictionary<NSString *, id> *> *)touchReceiverChainAtPoint:(CGPoint)point
                                                                    targetFrame:(CGRect)targetFrame
                                                                   appProcessID:(NSInteger)appProcessID
  NS_SWIFT_NAME(__touchReceiverChain(at:targetFrame:appProcessID:));

/// The element that the app reports as its responder, or nil when it reports none or only itself. An
/// accessible container answers for a focused input inside it, because the input is not in the tree.
+ (nullable id)responderElementForApplication:(XCUIApplication *)application
                                       before:(NSDate *)deadline
  NS_SWIFT_NAME(responderElement(of:before:));

/// The input that holds keyboard focus inside `container`, hit-tested at portrait-native screen
/// `points` in order (each value wraps a CGPoint). A hit counts only when it has keyboard focus, runs in the process of
/// `container`, and reaches `container` through its accessibility parents. Nil when no point passes
/// before `deadline`. Swift calls the typed `focusedInput(in:at:before:)`.
+ (nullable id<XCUIElementSnapshot>)focusedInputInContainer:(id)container
                                                   atPoints:(NSArray<NSValue *> *)points
                                                     before:(NSDate *)deadline
  NS_SWIFT_NAME(__focusedInput(in:at:before:));

/// The accessibility element that a snapshot describes.
+ (nullable id)accessibilityElementForSnapshot:(id)snapshot
  NS_SWIFT_NAME(accessibilityElement(of:));

/// Probes on-screen descendants whose visible frame extends past an enclosing scroll container
/// using the shared `AgentDeviceSelectOverflowProbeCandidates` selector, returning proven screen
/// visible points keyed by preorder node index.
+ (NSDictionary<NSNumber *, NSValue *> *)overflowVisiblePointsForNodes:(const AgentDeviceOverflowProbeNode *)nodes
                                                                 count:(NSUInteger)count
                                                              elements:(NSArray *)elements
                                                                screen:(CGRect)screen
                                                                before:(NSDate *)deadline
  NS_SWIFT_NAME(overflowVisiblePoints(nodes:count:elements:screen:before:));

/// Whether an attribute value carries a name: an NSString that trims to something. The walk uses
/// it so a whitespace-only identifier or label does not end the search past a cover, matching the
/// classifier's trimmed comparison.
+ (BOOL)hasNormalizedText:(nullable id)value NS_SWIFT_NAME(hasNormalizedText(_:));

@end

NS_ASSUME_NONNULL_END
