import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import {
  ANDROID_COMPARISON_BASELINE_MAX_AGE_MS,
  ANDROID_FRESHNESS_RETRY_BUDGET_MS,
  ANDROID_FRESHNESS_RETRY_DELAYS_MS,
  ANDROID_FRESHNESS_WINDOW_MS,
  androidFreshnessReason,
  buildSnapshotIdentifiedContent,
  buildSnapshotSignatures,
  captureFreshnessRecoveredAttempt,
  provesFreshAndroidTraversal,
  type SnapshotFreshnessAttemptShape,
  type SnapshotFreshnessMode,
  type SnapshotFreshnessWindow,
} from '@agent-device/capture-kit/snapshot-freshness';
import type { SessionState } from './session-state.ts';

/**
 * Session binding for the neutral snapshot-freshness facet (#1983).
 *
 * The staleness policy, its thresholds and the recovery loop live in
 * `packages/capture-kit/src/snapshot/snapshot-freshness/`. What stays here is the part that is genuinely daemon
 * assembly: reading and retiring the window that hangs off store-owned `SessionState`, and
 * choosing the comparison baseline from session snapshot lineage. This module is the declared
 * R7 owner of `SessionState.androidSnapshotFreshness`.
 */
export function markAndroidSnapshotFreshness(
  session: SessionState,
  action: string,
  baseline = session.snapshot,
): void {
  if (session.device.platform !== 'android') return;
  const comparisonBaseline = resolveAndroidComparisonBaseline(session, baseline);
  // Route-stuck recovery only makes sense against a baseline captured in a broad, comparable
  // shape. Interactive/scoped/depth-limited snapshots are still useful for users, but they are
  // too pruned to serve as a reliable "same route vs new route" baseline.
  const routeComparable = comparisonBaseline?.comparisonSafe === true;
  // The drop check judges against the SAME tree the count came from: a name either side holds
  // only because the other side never had it can say a new screen arrived (#4105).
  const countTree = (comparisonBaseline ?? baseline)?.nodes ?? [];
  session.androidSnapshotFreshness = {
    action,
    markedAt: Date.now(),
    baselineCount: countTree.length,
    baselineContent: buildSnapshotIdentifiedContent(countTree),
    baselineSignatures: routeComparable
      ? buildSnapshotSignatures(comparisonBaseline?.nodes ?? [])
      : undefined,
    routeComparable,
  };
}

function resolveAndroidComparisonBaseline(
  session: SessionState,
  baseline: SnapshotState | undefined,
): SnapshotState | undefined {
  if (baseline?.comparisonSafe === true) return baseline;
  const previous = session.lastComparisonSafeSnapshot;
  if (!previous || previous.comparisonSafe !== true) return baseline;
  return Date.now() - previous.createdAt <= ANDROID_COMPARISON_BASELINE_MAX_AGE_MS
    ? previous
    : baseline;
}

export function getActiveAndroidSnapshotFreshness(
  session: SessionState | undefined,
): SnapshotFreshnessWindow | undefined {
  if (!session || session.device.platform !== 'android') return undefined;
  const freshness = session.androidSnapshotFreshness;
  if (!freshness) return undefined;
  if (Date.now() - freshness.markedAt > ANDROID_FRESHNESS_WINDOW_MS) {
    delete session.androidSnapshotFreshness;
    return undefined;
  }
  return freshness;
}

export function clearAndroidSnapshotFreshness(session: SessionState | undefined): void {
  if (!session || session.device.platform !== 'android') return;
  delete session.androidSnapshotFreshness;
}

/**
 * Runs the facet's recovery loop with the Android policy and retry schedule bound to it, and
 * retires the session window when a trustworthy capture was seen.
 */
export async function captureAndroidFreshnessRecoveredAttempt<
  T extends SnapshotFreshnessAttemptShape,
>(
  params: {
    session: SessionState | undefined;
    interactiveOnly: boolean;
    androidFreshnessMode?: SnapshotFreshnessMode;
    capture: () => Promise<T>;
    assertCurrent?: () => void;
  },
  freshness: SnapshotFreshnessWindow,
): Promise<T> {
  return captureFreshnessRecoveredAttempt({
    capture: params.capture,
    classify: (attempt) =>
      androidFreshnessReason(
        {
          snapshot: attempt.snapshot,
          rawNodeCount: attempt.annotations.analysis?.rawNodeCount,
          cacheInvalidated: provesFreshAndroidTraversal(attempt.annotations.androidSnapshot),
        },
        freshness,
        { interactiveOnly: params.interactiveOnly, mode: params.androidFreshnessMode },
      ),
    window: freshness,
    retry: {
      retryBudgetMs: ANDROID_FRESHNESS_RETRY_BUDGET_MS,
      delaysMs: ANDROID_FRESHNESS_RETRY_DELAYS_MS,
    },
    onTrustworthyCapture: () => {
      params.assertCurrent?.();
      clearAndroidSnapshotFreshness(params.session);
    },
  });
}
