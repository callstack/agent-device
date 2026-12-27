/*
 * The bridge's reader, compiled against NativeAxClient. The bridge names the XCTAutomationSupport path
 * itself, so this file refuses that one load and leaves the bridge source unchanged.
 */

#import "NativeAxRuntime.h"

#import <dlfcn.h>

static void *_Nullable openNonXCTestImage(const char *path, int mode)
{
  return strstr(path, "/XCT") ? NULL : dlopen(path, mode);
}

#pragma push_macro("dlopen")
#undef dlopen
#define dlopen openNonXCTestImage
// Clang exempts a main file from this check, and an imported one loses the exemption.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wnullability-completeness"
#import "SnapshotBridgeRuntime.m"
#pragma clang diagnostic pop
#pragma pop_macro("dlopen")

@protocol NativeAxHitElement <AgentDeviceForegroundElement>
+ (nullable id<NativeAxHitElement>)elementAtCoordinate:(CGPoint)point withVisualPadding:(BOOL)padding;
- (nullable void *)elementRef;
@end

@implementation BridgeRuntime (NativeAxHitTest)

- (nullable NSDictionary *)factsOfElement:(id)element error:(NSError **)error
{
  NSArray<NSString *> *names = @[
    kAttributeElementType, kAttributeElementBaseType, kAttributeLabel, kAttributeValue, kAttributeIdentifier,
    kAttributeFrame, kAttributeAutomationType, kAttributeTraits,
  ];
  NSArray<NSNumber *> *numbers = _attributeNumbersForNames(names);
  if (numbers.count != names.count) return nil;
  NSMutableDictionary *options = [_defaultSnapshotParameters() mutableCopy];
  options[@"attributes"] = numbers;
  options[@"maxDepth"] = @0;
  options[@"maxChildren"] = @0;
  options[@"maxArrayCount"] = @0;
  NSDictionary *snapshot = [_framework userTestingSnapshotForElement:element options:options error:error];
  if (![snapshot isKindOfClass:NSDictionary.class]) return nil;
  return [self nodeFromSnapshot:snapshot
                  namesByNumber:[NSDictionary dictionaryWithObjects:names forKeys:numbers]
             interactionOptions:nil];
}

- (NSDictionary *)readHitForProcess:(pid_t)pid point:(CGPoint)point requestId:(NSString *)requestId
{
  Class<NativeAxHitElement> elementClass = (Class<NativeAxHitElement>)objc_lookUpClass("AXElement");
  if (![elementClass respondsToSelector:@selector(elementAtCoordinate:withVisualPadding:)]) {
    return failureResponse(requestId, @"unsupported", @"hit-test-unavailable", @"AXRuntime has no coordinate hit test");
  }
  [self assertAutomationMode:YES];
  NSError *ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES secondaryPanel:nil];
  if (ownerFailure) {
    return captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
  }
  id<NativeAxHitElement> element = [elementClass elementAtCoordinate:point withVisualPadding:NO];
  id reference = [element respondsToSelector:@selector(elementRef)] ? (__bridge id)[element elementRef] : nil;
  id hit = NSNull.null;
  if (reference) {
    NSError *readFailure = nil;
    NSDictionary *node = [self factsOfElement:reference error:&readFailure];
    if (!node) {
      return failureResponse(requestId, @"reader_unavailable", @"hit-element-unreadable",
          readFailure.localizedDescription ?: @"the hit element reported no facts");
    }
    hit = @{@"pid" : @([element pid]), @"node" : node};
  }
  ownerFailure = [self proofFailureForProcess:pid requireFullScreenWindow:YES secondaryPanel:nil];
  if (ownerFailure) {
    return captureFailureResponse(requestId, (SnapshotCaptureError)ownerFailure.code, ownerFailure.localizedDescription);
  }
  return @{
    kProtocolVersionKey : @(kProtocolVersion),
    kSourceVersionKey : kSourceVersion,
    kRequestIdKey : requestId,
    @"ok" : @YES,
    @"hit" : hit,
  };
}

- (NSDictionary *)hitTestForProcess:(pid_t)pid
                              point:(CGPoint)point
                      maxDurationMs:(NSUInteger)maxDurationMs
                          requestId:(NSString *)requestId
                         generation:(NSString *)generation
{
  SnapshotWatchdogState *state = [SnapshotWatchdogState new];
  dispatch_source_t watchdog = startRequestWatchdog(maxDurationMs, state);
  NSDictionary *response = nil;
  @try {
    response = [self readHitForProcess:pid point:point requestId:requestId];
  } @catch (NSException *exception) {
    response = failureResponse(requestId, @"reader_unavailable", @"private-api-exception",
        exception.reason ?: @"hit test raised an exception");
  } @finally {
    state.completed = YES;
    dispatch_source_cancel(watchdog);
  }
  NSMutableDictionary *identified = [response mutableCopy];
  identified[@"pid"] = @(pid);
  identified[@"generation"] = generation;
  return identified;
}
@end
