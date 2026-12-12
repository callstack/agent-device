import type { AndroidSnapshotBackendMetadata } from '@agent-device/contracts/capture';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type {
  SnapshotFreshnessAttempt,
  SnapshotFreshnessReason,
  SnapshotFreshnessMode,
  SnapshotFreshnessWindow,
} from './types.ts';

// How long after a navigation-sensitive action (press, click, back, open) to consider
// the Android UI hierarchy potentially stale.  Android's UIAutomator dump is async
// and can lag behind real transitions by up to ~2 s; 2.5 s gives a comfortable margin
// while avoiding unnecessary retries for steady-state interactions like typing.
export const ANDROID_FRESHNESS_WINDOW_MS = 2_500;
export const ANDROID_COMPARISON_BASELINE_MAX_AGE_MS = 5_000;

// Retry suspicious snapshots until this post-action deadline expires.  The delay
// sequence stays short in the happy path; the 600 ms tail retry is opportunistic
// and may be skipped when slower devices spend the budget inside each capture.
export const ANDROID_FRESHNESS_RETRY_BUDGET_MS = 1_500;
export const ANDROID_FRESHNESS_RETRY_DELAYS_MS = [250, 400, 600] as const;

// The smallest tree that can count as a settled destination while naming only names the baseline
// already carried. A narrower capture of the SAME screen legitimately drops below the count ratio
// and keeps only known names (the interactive filter hides the text a broad baseline kept), and at
// the 20% ratio upward it clears this floor, so steady-state captures keep paying no retries. The
// mid-transition dumps #4105 caught (2 nodes) sit far below both bounds.
const ANDROID_SETTLED_MINIMAL_DESTINATION_MIN_NODES = 4;

/**
 * Whether the helper proved this capture a complete read of the current hierarchy: it cleared the
 * platform node cache first, read a root, truncated nothing, and serialized every listed window
 * root. Captures without this proof can agree with each other on a stale tree.
 */
export function provesFreshAndroidTraversal(
  metadata: AndroidSnapshotBackendMetadata | undefined,
): boolean {
  return (
    metadata?.cacheInvalidated === true &&
    metadata.rootPresent === true &&
    metadata.helperTruncated === false &&
    metadata.missingRootWindowTypes?.length === 0
  );
}

export function isNavigationSensitiveAction(command: string): boolean {
  // Keep this set intentionally narrow. `type`, `fill`, and generic `swipe` happen far more
  // often than real route changes, so marking freshness for them would add retry latency to
  // common steady-state loops. We only opt in commands that regularly move to a new screen.
  return command === 'press' || command === 'click' || command === 'back' || command === 'open';
}

/**
 * Route signature of an Android snapshot, from the fields the Android backend actually carries.
 * The helper serializes no `role` (declared residue, #1832), so a signature keying on it
 * would compare constants and claim discrimination it does not have. `selected`
 * and `checked` are left out as a judgement call rather than an inability: a tab-bar tap flips
 * selection on two nodes and a toggle tap flips one checked state, which the 90%-identical
 * threshold below absorbs at every tree size this check runs on, so keying on them would only add
 * capture retries.
 */
export function buildSnapshotSignatures(nodes: SnapshotState['nodes']): string[] {
  return nodes.map((node) =>
    [
      node.depth ?? 0,
      node.type ?? '',
      node.label ?? '',
      node.value ?? '',
      node.identifier ?? '',
      node.enabled === false ? 'disabled' : 'enabled',
      node.hittable === true ? 'hittable' : 'not-hittable',
    ].join('|'),
  );
}

// A snapshot whose node count dropped to ≤20% of the previous capture is likely a
// stale or mid-transition dump.  The 12-node floor prevents false positives on
// already-tiny trees where fluctuation is normal.
export function isLikelyStaleSnapshotDrop(previousCount: number, currentCount: number): boolean {
  if (previousCount < 12) {
    return false;
  }
  return currentCount <= Math.floor(previousCount * 0.2);
}

/**
 * The whole "is this capture suspicious?" decision, in one place with its
 * thresholds: which of the three staleness shapes (if any) the attempt
 * matches against an active freshness window. `rawNodeCount` is the capture
 * backend's pre-filter node count when it disclosed one.
 */
export function androidFreshnessReason(
  attempt: SnapshotFreshnessAttempt,
  window: SnapshotFreshnessWindow,
  options: { interactiveOnly: boolean; mode?: SnapshotFreshnessMode },
): SnapshotFreshnessReason | null {
  // When interactive-only filtering produces zero visible nodes from ≥12 raw nodes,
  // the dump likely captured a transitional frame.  The 12-node floor avoids
  // false positives on deliberately minimal screens (splash, loading).
  if (
    options.interactiveOnly &&
    attempt.snapshot.nodes.length === 0 &&
    attempt.rawNodeCount !== undefined &&
    attempt.rawNodeCount >= 12
  ) {
    return 'empty-interactive';
  }

  if (options.mode === 'ref-refresh') {
    return null;
  }

  if (isLikelyStaleSnapshotDrop(window.baselineCount, attempt.snapshot.nodes.length)) {
    // A name the baseline never carried means a screen arrived. When every name is one the
    // baseline already carried, only a tree at or above the minimal-destination floor counts as
    // settled content: below it, the capture caught the old screen losing its content (#4105:
    // the 2-node mid-transition dump kept the toolbar's `Navigate up`, a name from the screen
    // being left, and that lone leftover made the drop look like a genuine minimal destination).
    if (showsUnseenContent(window.baselineContent, attempt.snapshot)) return null;
    const isSettledMinimalDestination =
      hasMeaningfulSnapshotContent(attempt.snapshot) &&
      attempt.snapshot.nodes.length >= ANDROID_SETTLED_MINIMAL_DESTINATION_MIN_NODES;
    return isSettledMinimalDestination ? null : 'sharp-drop';
  }

  if (attempt.cacheInvalidated === true) return null;

  return window.routeComparable &&
    isNavigationSensitiveAction(window.action) &&
    isLikelySnapshotStuckOnPreviousRoute(window.baselineSignatures, attempt.snapshot.nodes)
    ? 'stuck-route'
    : null;
}

/**
 * The names a tree carries: every node's trimmed label, value, and identifier. A capture's
 * content is judged against a baseline's names by set membership, never by position or state,
 * so the same control in a new place is the same name.
 */
export function buildSnapshotIdentifiedContent(nodes: SnapshotState['nodes']): string[] {
  const names = new Set<string>();
  for (const node of nodes) {
    for (const name of [node.label, node.value, node.identifier]) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (trimmed) names.add(trimmed);
    }
  }
  return [...names];
}

/**
 * Whether the capture names something the baseline never named — the destination's own content
 * arriving. Leftover chrome the baseline already listed proves nothing arrived (#4105: after a
 * `back`, the 21→2 mid-transition dump kept the toolbar's `Navigate up` button, a name from the
 * screen being left, and that lone leftover made the drop look like a genuine minimal destination).
 */
function showsUnseenContent(baselineContent: string[], snapshot: SnapshotState): boolean {
  const known = new Set(baselineContent);
  return buildSnapshotIdentifiedContent(snapshot.nodes).some((name) => !known.has(name));
}

function hasMeaningfulSnapshotContent(snapshot: SnapshotState): boolean {
  return snapshot.nodes.some(
    (node) =>
      node.hittable === true ||
      Boolean(node.label?.trim()) ||
      Boolean(node.value?.trim()) ||
      Boolean(node.identifier?.trim()),
  );
}

export function isLikelySnapshotStuckOnPreviousRoute(
  previousSignatures: string[] | undefined,
  currentNodes: SnapshotState['nodes'],
): boolean {
  if (!previousSignatures || previousSignatures.length === 0) {
    return false;
  }
  const total = Math.max(previousSignatures.length, currentNodes.length);
  // Trees smaller than 12 nodes are too small for meaningful route comparison —
  // minor UI updates can produce high overlap percentages by coincidence.
  if (total < 12) {
    return false;
  }
  const currentSignatures = buildSnapshotSignatures(currentNodes);
  const comparableLength = Math.min(previousSignatures.length, currentSignatures.length);
  let unchanged = 0;
  for (let index = 0; index < comparableLength; index += 1) {
    if (previousSignatures[index] === currentSignatures[index]) {
      unchanged += 1;
    }
  }
  const additions = Math.max(0, currentSignatures.length - previousSignatures.length);
  const removals = Math.max(0, previousSignatures.length - currentSignatures.length);
  // Consider the snapshot "stuck" when ≥90% of nodes are identical and the number of
  // additions/removals stays within 15% (or at least 3).  These thresholds accommodate
  // minor dynamic content (clocks, counters) while still detecting genuine route changes.
  const toleratedDelta = Math.max(3, Math.floor(total * 0.15));
  return (
    unchanged >= Math.floor(total * 0.9) &&
    additions <= toleratedDelta &&
    removals <= toleratedDelta
  );
}
