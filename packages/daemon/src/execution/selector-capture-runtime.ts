import type { CommandFlags } from '@agent-device/contracts/command';
import type { BackendSnapshotResult } from '@agent-device/contracts/backend';
import { buildSnapshotPresentationKey } from '@agent-device/kernel/snapshot';
import {
  inheritPostGestureOutcome,
  isPostGestureRestUnproven,
  type SnapshotState,
} from '@agent-device/contracts/snapshot';
import { snapshotPresentationOptionsFromFlags } from '@agent-device/capture-kit/snapshot-state';
import { isSparseSnapshotQualityVerdict } from '@agent-device/capture-kit/snapshot-quality-verdict';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionRef, SessionState } from '../core/session-state.ts';
import { SessionStore } from '../core/session-store.ts';
import { recordCaptureProof } from '../core/capture-disclosure.ts';
import type { RequestCaptureProof } from '../core/capture-disclosure.ts';
import { captureSnapshot } from '../core/snapshot-capture.ts';
import { setSessionSnapshot } from './session-snapshot.ts';
import { getActiveAndroidSnapshotFreshness } from '../core/session-snapshot-freshness.ts';
import { isPostGestureStabilizationPending } from '../core/deferred-interaction-outcome.ts';
import { isOutdatedObservation } from '../core/ref-frame.ts';
import type { BoundSelectorCapture } from './selector-capture-binding.ts';
import { buildRuntimeCaptureInput } from '../core/snapshot-runtime-capture-input.ts';
import { isLegacySparseIosInteractiveSnapshot } from '@agent-device/selectors/absence-observation';

const SELECTOR_CAPTURE_CACHE_TTL_MS = 750;

export type SelectorCaptureRuntimeParams = {
  ref: SessionRef | undefined;
  device: SessionState['device'];
  sessionStore: SessionStore;
  sessionName: string;
  req: DaemonRequest;
  logPath?: string;
  // Sessionless routes have no session record to read the consumed capture back from, so the
  // capture runtime reports every consumed snapshot here for response-level disclosures.
  consumedSnapshot?: { state?: SnapshotState };
  /**
   * Filled ONLY by a capture this request actually took, never by a cache tier — the foreground
   * repair a route may disclose has to be one the route paid for (#2682).
   */
  captureProof?: RequestCaptureProof;
  /**
   * The request-bound capture from `resolveBoundSelectorCapture`: every cache tier, recovery
   * re-capture, and poll below reaches the platform through it. Required since find (R35) —
   * every selector command admits before it captures, so there is no legacy branch left.
   */
  capture: BoundSelectorCapture;
};

/**
 * Callers opt into the cache tiers they already owned before this module:
 * find leaves session snapshots and post-gesture bypass off, selector reads enable both,
 * and polling/fresh wait captures set forceFresh.
 */
type SelectorCaptureCachePolicy = {
  forceFresh?: boolean;
  useSessionSnapshot?: boolean;
  bypassForPostGestureStabilization?: boolean;
};

type SelectorCaptureRecoveryPolicy = {
  legacyIosSparse?: {
    query: string;
    shouldScope: boolean;
  };
  sparseVerdictQueryScope?: {
    query: string;
    shouldScope: boolean;
  };
};

type SelectorCaptureRequest = {
  flags: CommandFlags | undefined;
  signal?: AbortSignal;
  includeRects?: boolean;
  requireTestIds?: boolean;
  outPath?: string;
  snapshotScope?: string;
  cache?: SelectorCaptureCachePolicy;
  recovery?: SelectorCaptureRecoveryPolicy;
};

type SelectorCaptureResult = BackendSnapshotResult & { snapshot: SnapshotState };

export function createSelectorCaptureRuntime(params: SelectorCaptureRuntimeParams) {
  const { sessionStore, ref } = params;
  let lastSnapshotAt = 0;
  let lastSnapshotResult: SelectorCaptureResult | undefined;
  let lastSnapshotCacheKey: string | undefined;

  const remember = (result: SelectorCaptureResult): SelectorCaptureResult => {
    if (params.consumedSnapshot) params.consumedSnapshot.state = result.snapshot;
    return result;
  };

  const capture = async (request: SelectorCaptureRequest): Promise<SelectorCaptureResult> => {
    const session = ref ? sessionStore.requireCurrent(ref) : undefined;
    const timestamp = Date.now();
    const cacheKey = selectorCaptureCacheKey(request, params.req.flags?.out);
    const reusableLastSnapshot = readReusableLastSnapshot({
      timestamp,
      lastSnapshotAt,
      lastSnapshotResult,
      lastSnapshotCacheKey,
      session,
      request,
      cacheKey,
    });
    if (reusableLastSnapshot) {
      return remember(reusableLastSnapshot);
    }

    const sessionSnapshot = reusableSessionSnapshot({ session, timestamp, request });
    if (sessionSnapshot) {
      lastSnapshotAt = sessionSnapshot.createdAt;
      lastSnapshotResult = { snapshot: sessionSnapshot };
      lastSnapshotCacheKey = cacheKey;
      return remember(lastSnapshotResult);
    }

    const snapshot = await captureSelectorSnapshot({ params, request });
    request.signal?.throwIfAborted();
    const result = { snapshot };
    updateSessionSnapshot({ ref, sessionStore, snapshot });
    lastSnapshotAt = timestamp;
    lastSnapshotResult = result;
    lastSnapshotCacheKey = cacheKey;
    return remember(result);
  };

  return { capture };
}

async function captureSelectorSnapshot(params: {
  params: SelectorCaptureRuntimeParams;
  request: SelectorCaptureRequest;
}): Promise<SnapshotState> {
  const { params: runtimeParams, request } = params;
  const snapshot = await runCapture(runtimeParams, request, request.snapshotScope);
  if (request.recovery?.legacyIosSparse && isLegacySparseIosInteractiveSnapshot(snapshot)) {
    return inheritPostGestureOutcome(
      snapshot,
      await recoverLegacySparseIosSnapshot({
        runtimeParams,
        request,
        policy: request.recovery.legacyIosSparse,
      }),
    );
  }
  if (
    request.recovery?.sparseVerdictQueryScope?.shouldScope &&
    isSparseSnapshotQualityVerdict(snapshot.snapshotQuality)
  ) {
    return inheritPostGestureOutcome(
      snapshot,
      await recoverSparseVerdictWithQueryScope({
        runtimeParams,
        request,
        policy: request.recovery.sparseVerdictQueryScope,
        snapshot,
      }),
    );
  }
  return snapshot;
}

async function recoverLegacySparseIosSnapshot(params: {
  runtimeParams: SelectorCaptureRuntimeParams;
  request: SelectorCaptureRequest;
  policy: NonNullable<SelectorCaptureRecoveryPolicy['legacyIosSparse']>;
}): Promise<SnapshotState> {
  const { runtimeParams, request, policy } = params;
  try {
    return await runCapture(runtimeParams, request, undefined, false);
  } catch (error) {
    if (!policy.shouldScope) throw error;
    return await runCapture(runtimeParams, request, policy.query, false);
  }
}

async function recoverSparseVerdictWithQueryScope(params: {
  runtimeParams: SelectorCaptureRuntimeParams;
  request: SelectorCaptureRequest;
  policy: NonNullable<SelectorCaptureRecoveryPolicy['sparseVerdictQueryScope']>;
  snapshot: SnapshotState;
}): Promise<SnapshotState> {
  const { runtimeParams, request, policy, snapshot } = params;
  try {
    return await runCapture(runtimeParams, request, policy.query, false);
  } catch {
    return snapshot;
  }
}

async function runCapture(
  params: SelectorCaptureRuntimeParams,
  request: SelectorCaptureRequest,
  snapshotScope: string | undefined,
  interactiveOnly = request.flags?.snapshotInteractiveOnly,
): Promise<SnapshotState> {
  const session = params.ref ? params.sessionStore.requireCurrent(params.ref) : undefined;
  const flags = {
    ...request.flags,
    snapshotInteractiveOnly: interactiveOnly,
  };
  const boundCapture = params.capture;
  const capture = await captureSnapshot({
    device: params.device,
    session,
    flags,
    logPath: params.logPath ?? '',
    snapshotScope,
    includeRects: request.includeRects,
    signal: request.signal,
    captureData: async () =>
      await boundCapture(
        buildRuntimeCaptureInput({
          flags,
          logPath: params.logPath ?? '',
          meta: params.req.meta,
          session,
          snapshotScope,
          includeRects: request.includeRects,
          requireTestIds: request.requireTestIds,
          // The POLL's remaining budget, not the request's. A binding's signal is fixed at
          // bind time and `wait` binds once and polls many times, so without this the
          // deadline never reaches the platform: a stalled capture would consume the whole
          // request instead of producing the `capture-stalled` verdict.
          signal: request.signal,
        }),
      ),
  });
  // Recorded here rather than at the caller that consumes the result: a sparse recovery re-capture
  // DISCARDS this tree and returns a fresh one, and the repair this capture paid for belongs to the
  // request, not to whichever tree survives (#2682).
  return recordCaptureProof(params.captureProof, capture.snapshot);
}

function readReusableLastSnapshot(params: {
  timestamp: number;
  lastSnapshotAt: number;
  lastSnapshotResult: SelectorCaptureResult | undefined;
  lastSnapshotCacheKey: string | undefined;
  session: SessionState | undefined;
  request: SelectorCaptureRequest;
  cacheKey: string;
}): SelectorCaptureResult | undefined {
  const {
    timestamp,
    lastSnapshotAt,
    lastSnapshotResult,
    lastSnapshotCacheKey,
    session,
    request,
    cacheKey,
  } = params;
  if (request.cache?.forceFresh === true) return undefined;
  if (!lastSnapshotResult) return undefined;
  if (lastSnapshotCacheKey !== cacheKey) return undefined;
  if (timestamp - lastSnapshotAt >= SELECTOR_CAPTURE_CACHE_TTL_MS) return undefined;
  if (getActiveAndroidSnapshotFreshness(session)) return undefined;
  if (shouldBypassForPostGestureStabilization(session, request)) return undefined;
  return lastSnapshotResult;
}

function reusableSessionSnapshot(params: {
  session: SessionState | undefined;
  timestamp: number;
  request: SelectorCaptureRequest;
}): SnapshotState | undefined {
  const { session, timestamp, request } = params;
  const snapshot = session?.snapshot;
  if (!snapshot || isOutdatedObservation(snapshot)) return undefined;
  if (!canUseSessionSnapshotCache(session, request)) return undefined;
  if (!isFreshSelectorSnapshot(snapshot, timestamp)) return undefined;
  if (snapshot.presentationKey !== presentationKeyFor(request)) return undefined;
  return snapshot;
}

function canUseSessionSnapshotCache(
  session: SessionState,
  request: SelectorCaptureRequest,
): boolean {
  if (request.cache?.forceFresh === true) return false;
  if (request.cache?.useSessionSnapshot !== true) return false;
  if (getActiveAndroidSnapshotFreshness(session)) return false;
  if (shouldBypassForPostGestureStabilization(session, request)) return false;
  return !isPostGestureRestUnproven(session.snapshot?.postGestureOutcome);
}

function isFreshSelectorSnapshot(snapshot: SnapshotState, timestamp: number): boolean {
  return timestamp - snapshot.createdAt < SELECTOR_CAPTURE_CACHE_TTL_MS;
}

function shouldBypassForPostGestureStabilization(
  session: SessionState | undefined,
  request: SelectorCaptureRequest,
): boolean {
  return (
    request.cache?.bypassForPostGestureStabilization === true &&
    isPostGestureStabilizationPending(session)
  );
}

function presentationKeyFor(request: SelectorCaptureRequest): string {
  return buildSnapshotPresentationKey(
    snapshotPresentationOptionsFromFlags(flagsForPresentation(request)),
  );
}

function selectorCaptureCacheKey(
  request: SelectorCaptureRequest,
  defaultOutPath: string | undefined,
): string {
  return JSON.stringify({
    presentationKey: presentationKeyFor(request),
    includeRects: request.includeRects === true,
    outPath: request.outPath ?? defaultOutPath ?? null,
  });
}

function flagsForPresentation(request: SelectorCaptureRequest): CommandFlags | undefined {
  if (request.snapshotScope === undefined) return request.flags;
  return {
    ...request.flags,
    snapshotScope: request.snapshotScope,
  };
}

function updateSessionSnapshot(params: {
  ref: SessionRef | undefined;
  sessionStore: SessionStore;
  snapshot: SnapshotState;
}): void {
  const { ref, sessionStore, snapshot } = params;
  if (!ref || isSparseSnapshotQualityVerdict(snapshot.snapshotQuality)) return;
  setSessionSnapshot(sessionStore.requireCurrent(ref), snapshot);
}
