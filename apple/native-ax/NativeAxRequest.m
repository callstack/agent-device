/*
 * The bridge's request rules plus hit testing and a process identity probe. Every other verb goes to the bridge's own
 * handler, so its validation and refusals are the bridge's.
 */

#import "NativeAxRuntime.h"

#define SnapshotBridgeHandleRequest handleBridgeRequest
// Clang exempts a main file from this check, and an imported one loses the exemption.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wnullability-completeness"
#import "SnapshotBridgeRequest.m"
#pragma clang diagnostic pop
#undef SnapshotBridgeHandleRequest

NSDictionary *SnapshotBridgeHandleRequest(NSDictionary *request);

static BOOL finiteCoordinate(id value, double *output)
{
  if (![value isKindOfClass:NSNumber.class]) return NO;
  if (CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) return NO;
  *output = [value doubleValue];
  return isfinite(*output);
}

static NSDictionary *handleHitTest(NSDictionary *request)
{
  NSString *requestId = [request[kRequestIdKey] isKindOfClass:NSString.class] ? request[kRequestIdKey] : @"";
  NSString *generation = [request[@"generation"] isKindOfClass:NSString.class] ? request[@"generation"] : @"";
  NSUInteger pid = 0;
  NSUInteger maxDurationMs = 0;
  double x = 0;
  double y = 0;
  if (!validBoundInteger(request[@"pid"], 1, INT_MAX, &pid) || generation.length == 0 ||
      !validBoundInteger(request[@"maxDurationMs"], 1, kMaximumDurationMs, &maxDurationMs) ||
      !finiteCoordinate(request[@"x"], &x) || !finiteCoordinate(request[@"y"], &y)) {
    return failureResponse(requestId, @"bad_request", @"hit-test-invalid",
        @"hitTest needs a target pid, a generation, a duration bound, and a finite point");
  }
  NSString *setupError = nil;
  BridgeRuntime *runtime = sharedRuntime(&setupError);
  if (!runtime) return failureResponse(requestId, @"unsupported", @"runtime-unavailable", setupError);
  return [runtime hitTestForProcess:(pid_t)pid point:CGPointMake(x, y) maxDurationMs:maxDurationMs
                          requestId:requestId generation:generation];
}

NSDictionary *SnapshotBridgeHandleRequest(NSDictionary *request)
{
  // SnapshotBridge.m stamps every successful PID reply with the process start time
  // after checking it before and after the handler. No AX request is needed here.
  if ([request[@"verb"] isEqual:@"processIdentity"]) {
    NSString *requestId = [request[kRequestIdKey] isKindOfClass:NSString.class] ? request[kRequestIdKey] : @"";
    if (!validBoundInteger(request[@"pid"], 1, INT_MAX, NULL) ||
        ![request[@"generation"] isKindOfClass:NSString.class] || ![request[@"generation"] length])
      return failureResponse(requestId, @"bad_request", @"identity-invalid", @"processIdentity needs a pid and generation");
    return @{kProtocolVersionKey : @(kProtocolVersion), kSourceVersionKey : kSourceVersion,
             kRequestIdKey : requestId, @"ok" : @YES, @"pid" : request[@"pid"], @"generation" : request[@"generation"]};
  }
  return [request[@"verb"] isEqual:@"hitTest"] ? handleHitTest(request) : handleBridgeRequest(request);
}
