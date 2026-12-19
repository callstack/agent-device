import {
  copySnapshotClickabilityEvidence,
  copySnapshotScreenReaderOrderEvidence,
  publicSnapshotCaptureAnnotations,
  snapshotCaptureAnnotationsFrom,
  type AuditSnapshotCommandResult,
  type DiffSnapshotCommandResult,
  type PublicSnapshotCaptureAnnotations,
  type SnapshotCaptureAnnotations,
  type SnapshotDiagnosticsSummary,
} from '@agent-device/contracts/capture';
import { AppError } from '@agent-device/kernel/errors';
import { isSameSnapshotPresentation } from '@agent-device/kernel/snapshot';
import { androidSnapshotSystemSurface, normalizeType } from '@agent-device/contracts/snapshot';
import { snapshotProducerFacts } from '@agent-device/contracts/snapshot-producers';
import type {
  PresentedSurface,
  SnapshotKeyboardBandFact,
  SnapshotNode,
  SnapshotUnchanged,
  SnapshotViewportSize,
  SnapshotVisibility,
} from '@agent-device/kernel/snapshot';
import type { PostGestureOutcome, SnapshotState } from '@agent-device/contracts/snapshot-model';
import type {
  BackendSnapshotOptions,
  BackendSnapshotResult,
} from '@agent-device/contracts/backend';
import type {
  AgentDeviceRuntime,
  CommandSessionRecord,
} from '@agent-device/contracts/runtime-contract';
import {
  buildSnapshotDiff,
  countSnapshotComparableLines,
} from '@agent-device/capture-kit/snapshot-diff';
import {
  renderSnapshotQualityWarnings,
  truncatedCaptureWarning,
} from '@agent-device/capture-kit/quality-warnings';
import { isLikelyStaleSnapshotDrop } from '@agent-device/capture-kit/snapshot-freshness';
import { formatPostGestureOutcomeWarning } from '@agent-device/capture-kit/post-gesture-stability';
import { buildSnapshotVisibility } from '@agent-device/capture-kit/snapshot-visibility';
import { systemSurfaceDisclosure } from '@agent-device/contracts/system-surface-disclosure';
import { formatReactNativeOverlayWarning } from '@agent-device/capture-kit/react-native-overlay';
import { reactNativeOverlaySurfaceFromCapture } from '@agent-device/contracts/react-native-overlay';
import { now } from '../../runtime-common.ts';
import type {
  AuditSnapshotCommandOptions,
  DiffSnapshotCommandOptions,
  RuntimeCommand,
  SnapshotCommandOptions,
} from '../../runtime-types.ts';
import {
  buildUnchangedSnapshotMetadata,
  ensureSnapshotPresentationKey,
} from './snapshot-unchanged.ts';

export type SnapshotCommandResult = {
  nodes: SnapshotNode[];
  truncated?: boolean;
  appName?: string;
  appBundleId?: string;
  visibility?: SnapshotVisibility;
  unchanged?: SnapshotUnchanged;
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  /**
   * The keyboard band this capture's producer measured (#2660). The acting commands read it off the
   * session state they act with; it is published here so a caller can see why a tap behind the
   * keyboard was refused without reconstructing the band from the tree.
   */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * The box this capture's rects are measured in, as its producer measured it (#3182) — the same
   * space and orientation as the nodes beside it. Absent means the producer measured no box, never
   * a zero. See `CaptureSnapshotResult.viewport` for what each producer measures.
   */
  viewport?: SnapshotViewportSize;
  /**
   * iOS: whether this capture read a modal presentation over the app (#3565), decided on the acquired
   * tree before interactive filtering, compaction, depth, or scope. `'absent'` is read, never
   * defaulted; a producer that could not decide says `'unknown'` and one that never classified — every
   * non-iOS backend — publishes nothing.
   */
  presentedSurface?: PresentedSurface;
  /**
   * What the post-gesture or post-open wait concluded about this tree, when it found the surface
   * not at rest: still changing, unchanged by the gesture, or, after an app launch, still loading.
   */
  postGestureOutcome?: PostGestureOutcome;
} & PublicSnapshotCaptureAnnotations;

type SnapshotCapture = {
  snapshot: SnapshotState;
  result: BackendSnapshotResult;
  session: CommandSessionRecord | undefined;
  annotations: SnapshotCaptureAnnotations;
  warnings: string[];
};

export const snapshotCommand: RuntimeCommand<
  SnapshotCommandOptions,
  SnapshotCommandResult
> = async (runtime, options): Promise<SnapshotCommandResult> => {
  const capture = await captureRuntimeSnapshot(runtime, options);
  const unchanged = buildUnchangedSnapshotMetadata({
    previous: capture.session?.snapshot,
    current: capture.snapshot,
    options,
    identity: {
      previousAppBundleId: capture.session?.appBundleId,
      currentAppBundleId: capture.result.appBundleId ?? capture.session?.appBundleId,
    },
  });
  await runtime.sessions.set(nextSnapshotSession(options.session, capture));
  const truncated = snapshotTruncationForResult(capture.snapshot);
  return copySnapshotClickabilityEvidence(capture.snapshot, {
    nodes: capture.snapshot.nodes,
    ...(truncated === undefined ? {} : { truncated }),
    visibility: buildSnapshotVisibility({
      nodes: capture.snapshot.nodes,
      backend: capture.snapshot.backend,
      snapshotRaw: options.raw,
    }),
    ...publicSnapshotCaptureAnnotations({
      ...capture.annotations,
      warnings: capture.warnings,
    }),
    ...(unchanged ? { unchanged } : {}),
    ...(capture.result.snapshotDiagnostics
      ? { snapshotDiagnostics: capture.result.snapshotDiagnostics }
      : {}),
    ...(capture.snapshot.keyboard ? { keyboard: capture.snapshot.keyboard } : {}),
    ...(capture.snapshot.viewport ? { viewport: capture.snapshot.viewport } : {}),
    ...(capture.snapshot.presentedSurface
      ? { presentedSurface: capture.snapshot.presentedSurface }
      : {}),
    ...(capture.snapshot.postGestureOutcome
      ? { postGestureOutcome: capture.snapshot.postGestureOutcome }
      : {}),
    ...snapshotAppFields(capture),
  });
};

export const diffSnapshotCommand: RuntimeCommand<
  DiffSnapshotCommandOptions,
  DiffSnapshotCommandResult
> = async (runtime, options): Promise<DiffSnapshotCommandResult> => {
  if (options.observeOnly === true) {
    throw new AppError('INVALID_ARGS', 'observeOnly is supported by snapshot, not diff.');
  }
  const capture = await captureRuntimeSnapshot(runtime, options);
  const flattenForDiff = options.interactiveOnly === true;
  const stored = capture.session?.snapshot;
  const previousSnapshot =
    stored && isSameSnapshotPresentation(stored.presentation, capture.snapshot.presentation)
      ? stored
      : undefined;
  const nextSession = nextSnapshotSession(options.session, capture);

  if (!previousSnapshot) {
    const unchanged = countSnapshotComparableLines(capture.snapshot.nodes, {
      flatten: flattenForDiff,
    });
    await runtime.sessions.set(nextSession);
    return {
      mode: 'snapshot',
      baselineInitialized: true,
      summary: {
        additions: 0,
        removals: 0,
        unchanged,
      },
      lines: [],
      ...(capture.warnings.length > 0 ? { warnings: capture.warnings } : {}),
    };
  }

  const diff = buildSnapshotDiff(previousSnapshot.nodes, capture.snapshot.nodes, {
    flatten: flattenForDiff,
  });
  await runtime.sessions.set(nextSession);
  return {
    mode: 'snapshot',
    baselineInitialized: false,
    summary: diff.summary,
    lines: diff.lines,
    ...(capture.warnings.length > 0 ? { warnings: capture.warnings } : {}),
  };
};

/**
 * One fresh full-tree capture, audited on the captured nodes. The capture replaces the session
 * snapshot like `snapshot` does, so the refs in the findings address the stored tree. The audit
 * module loads on first use: no other command pays for it.
 */
export const auditSnapshotCommand: RuntimeCommand<
  AuditSnapshotCommandOptions,
  AuditSnapshotCommandResult
> = async (runtime, options): Promise<AuditSnapshotCommandResult> => {
  const { auditSnapshotState, matchNativeAuditFindings } =
    await import('@agent-device/capture-kit/snapshot-audit');
  const capture = await captureRuntimeSnapshot(
    runtime,
    options,
    runtime.backend.platform === 'web' ? { includeRects: true } : undefined,
  );
  const audit = await auditSnapshotState(capture.snapshot, {
    platform: runtime.backend.platform,
    producer: capture.snapshot.producer,
    target: options.target,
    pixelDensity: capture.annotations.androidSnapshot?.pixelDensity,
    truncated: snapshotTruncationForResult(capture.snapshot),
  });
  const nativeFindings = runtime.backend.accessibilityAudit
    ? await runtime.backend.accessibilityAudit({
        appBundleId: capture.result.appBundleId ?? capture.session?.appBundleId,
        requestId: options.requestId,
        signal: options.signal ?? runtime.signal,
      })
    : [];
  await runtime.sessions.set(nextSnapshotSession(options.session, capture));
  return {
    ...audit,
    findings: [
      ...audit.findings,
      ...matchNativeAuditFindings(nativeFindings, capture.snapshot.nodes, audit.findings),
    ],
    ...(capture.warnings.length > 0 ? { warnings: capture.warnings } : {}),
  };
};

async function captureRuntimeSnapshot(
  runtime: AgentDeviceRuntime,
  options: SnapshotCommandOptions,
  captureOptions?: Pick<BackendSnapshotOptions, 'includeRects'>,
): Promise<SnapshotCapture> {
  if (!runtime.backend.captureSnapshot) {
    throw new AppError('UNSUPPORTED_OPERATION', 'snapshot is not supported by this backend');
  }

  const sessionName = options.session ?? 'default';
  const session = await runtime.sessions.get(sessionName);
  const result = await runtime.backend.captureSnapshot(
    {
      session: sessionName,
      requestId: options.requestId,
      appId: session?.appId,
      appBundleId: session?.appBundleId,
      signal: options.signal ?? runtime.signal,
      metadata: options.metadata,
    },
    {
      interactiveOnly: options.interactiveOnly,
      depth: options.depth,
      scope: options.scope,
      raw: options.raw,
      customActions: options.customActions,
      ...captureOptions,
      ...(options.observeOnly === undefined ? {} : { observeOnly: options.observeOnly }),
    },
  );
  const snapshot = copySnapshotScreenReaderOrderEvidence(
    result.snapshot,
    copySnapshotClickabilityEvidence(
      result.snapshot,
      ensureSnapshotPresentationKey(result.snapshot, options),
    ),
  );
  const annotations = snapshotCaptureAnnotationsFrom(result);
  const warningTime = now(runtime);
  return {
    snapshot,
    result,
    session,
    annotations,
    warnings: buildSnapshotWarnings({
      result,
      annotations,
      snapshot,
      options,
      session,
      capturedAt: snapshot.createdAt,
      runtimeNow: warningTime,
    }),
  };
}

function nextSnapshotSession(
  requestedName: string | undefined,
  capture: SnapshotCapture,
): CommandSessionRecord {
  const name = capture.session?.name ?? requestedName ?? 'default';
  return {
    ...(capture.session ?? { name }),
    name,
    snapshot: capture.snapshot,
    appName: capture.result.appName ?? capture.session?.appName,
    appBundleId: capture.result.appBundleId ?? capture.session?.appBundleId,
  };
}

/**
 * A capture can prove another foreground owner or explicitly report an unknown owner.
 * Neither changes which app the session keeps for close.
 */
function snapshotAppFields(capture: SnapshotCapture): {
  appName?: string;
  appBundleId?: string;
} {
  const sessionApp = capture.result.appBundleId ?? capture.session?.appBundleId;
  const { foregroundOwnerApp, androidSnapshot } = capture.annotations;
  const foreground = foregroundOwnerApp?.bundleId ?? androidSnapshot?.foregroundWindowPackage;
  if (!foreground && foregroundOwnerApp === null) return {};
  const shownApp = foreground ?? sessionApp;
  const appName =
    shownApp === sessionApp ? (capture.result.appName ?? capture.session?.appName) : shownApp;
  return {
    ...(appName || shownApp ? { appName: appName ?? shownApp } : {}),
    ...(shownApp ? { appBundleId: shownApp } : {}),
  };
}

/**
 * A capture that reported nothing about truncation is only "not truncated" when its producer
 * actually observes truncation. Producers that do not (Appium page source, the Limrun element
 * tree) leave it unknown rather than having the absence upgraded to `false` (#2188 invariant 5).
 */
function snapshotTruncationForResult(snapshot: SnapshotState): boolean | undefined {
  if (snapshot.truncated !== undefined) return snapshot.truncated;
  if (snapshot.backend !== 'xctest' || snapshot.producer === undefined) return false;
  // A producer this host does not list cannot vouch for truncation, so it stays unknown too.
  return snapshotProducerFacts(snapshot.producer)?.truncation === 'available' ? false : undefined;
}

function buildSnapshotWarnings(params: {
  result: BackendSnapshotResult;
  annotations: SnapshotCaptureAnnotations;
  snapshot: SnapshotState;
  options: SnapshotCommandOptions;
  session: CommandSessionRecord | undefined;
  capturedAt: number;
  runtimeNow: number;
}): string[] {
  const warnings = [...(params.annotations.warnings ?? [])];
  if (params.annotations.quality) {
    warnings.push(
      ...renderSnapshotQualityWarnings(params.annotations.quality, params.snapshot.nodes),
    );
  }
  warnings.push(...truncatedCaptureWarning(snapshotTruncationForResult(params.snapshot)));
  if (params.snapshot.postGestureOutcome) {
    warnings.push(formatPostGestureOutcomeWarning(params.snapshot.postGestureOutcome));
  }
  warnings.push(...buildEmptyAndroidInteractiveWarnings(params));
  if (!params.annotations.quality) {
    // Legacy runners without a structured verdict keep the old daemon-side heuristics.
    warnings.push(...buildSparseIosInteractiveWarnings(params));
    warnings.push(...buildMergedAccessibilityLeafWarnings(params.snapshot.nodes));
  }

  const reactNativeOverlayWarning = formatReactNativeOverlayWarning(
    params.snapshot.nodes,
    reactNativeOverlaySurfaceFromCapture(params.snapshot),
  );
  if (reactNativeOverlayWarning) warnings.push(reactNativeOverlayWarning);

  const systemSurfaceWarning = systemSurfaceDisclosure(
    params.snapshot.systemSurface ??
      androidSnapshotSystemSurface(params.annotations.androidSnapshot),
  );
  if (systemSurfaceWarning) warnings.push(systemSurfaceWarning);

  const recentDropWarning = formatRecentSnapshotDropWarning(params);
  if (recentDropWarning) warnings.push(recentDropWarning);

  warnings.push(...formatFreshnessWarnings(params.annotations.freshness, params.snapshot.backend));
  return Array.from(new Set(warnings));
}

function buildSparseIosInteractiveWarnings(params: {
  snapshot: SnapshotState;
  options: SnapshotCommandOptions;
}): string[] {
  if (
    params.snapshot.backend !== 'xctest' ||
    params.options.interactiveOnly !== true ||
    params.snapshot.nodes.length !== 1
  ) {
    return [];
  }

  const root = params.snapshot.nodes[0];
  if (!isApplicationRoot(root)) return [];

  // A capture without a producer comes from a legacy runner, which reads through XCTest queries.
  const warning =
    params.snapshot.producer === undefined
      ? 'xctest-query'
      : (snapshotProducerFacts(params.snapshot.producer)?.sparseRootWarning ?? 'none');
  return warning === 'none' ? [] : [SPARSE_ROOT_WARNINGS[warning]];
}

const SPARSE_ROOT_WARNINGS = {
  'xctest-query':
    'iOS interactive snapshot exposed only the application root. XCTest accessibility queries can fail to enumerate some simulator UI trees even when screenshots and direct gestures still work. Use screenshot as visual truth, try a scoped/full snapshot for diagnostics, and prefer direct selectors when known.',
  'appium-page-source':
    'Appium page source exposed only the application root. Descendants may be absent from the acquired hierarchy; use snapshot --raw to inspect the source and verify the app accessibility tree.',
} as const;

function isApplicationRoot(node: SnapshotNode | undefined): boolean {
  if (!node) return false;
  return normalizeType(node.type ?? '') === 'application';
}

const MERGED_LEAF_MIN_SEGMENTS = 10;

/**
 * A leaf whose label joins many short segments is the signature of a container marked as an
 * accessibility element: the platform folds every descendant into one merged node, so the
 * children exist on screen but cannot be addressed by assistive tech or automation. This is
 * an app-side accessibility bug, not a snapshot failure — the same merged element is all
 * VoiceOver users get.
 */
function buildMergedAccessibilityLeafWarnings(nodes: SnapshotState['nodes']): string[] {
  const parents = new Set(
    nodes.map((node) => node.parentIndex).filter((index) => index !== undefined),
  );
  return nodes
    .filter((node) => {
      if (parents.has(node.index)) return false;
      const type = node.type?.toLowerCase() ?? '';
      if (type.includes('text')) return false;
      const label = node.label ?? '';
      return label.split(', ').length > MERGED_LEAF_MIN_SEGMENTS;
    })
    .map((node) => {
      const segments = (node.label ?? '').split(', ').length;
      const name = node.identifier ? ` (${node.identifier})` : '';
      return `@${node.ref} [${node.type ?? 'element'}]${name} merges ~${segments} labels into a single accessibility element. The app likely marks a container as accessible, which hides every descendant from assistive tech and automation — the children cannot be addressed individually. Fix the app's accessibility (mark the rows, not the container); until then use screenshot as visual truth and coordinate taps.`;
    });
}

// fallow-ignore-next-line complexity
function buildEmptyAndroidInteractiveWarnings(params: {
  annotations: SnapshotCaptureAnnotations;
  snapshot: SnapshotState;
  options: SnapshotCommandOptions;
}): string[] {
  const analysis = params.annotations.analysis;
  if (
    params.snapshot.backend !== 'android' ||
    params.options.interactiveOnly !== true ||
    params.snapshot.nodes.length > 0 ||
    !analysis ||
    (analysis.rawNodeCount ?? 0) < 12
  ) {
    return [];
  }

  const warnings = [
    `Interactive snapshot is empty after filtering ${analysis.rawNodeCount} raw Android nodes. Likely causes: the app content is not accessibility-visible yet, a transient route change, or depth/filter options hid the target.`,
  ];
  if (
    typeof params.options.depth === 'number' &&
    typeof analysis.maxDepth === 'number' &&
    analysis.maxDepth >= params.options.depth + 2
  ) {
    warnings.push(
      `Interactive output is empty at depth ${params.options.depth}; retry without -d.`,
    );
  }
  return warnings;
}

function formatRecentSnapshotDropWarning(params: {
  annotations: SnapshotCaptureAnnotations;
  snapshot: SnapshotState;
  session: CommandSessionRecord | undefined;
  capturedAt: number;
  runtimeNow: number;
}): string | undefined {
  const previousSnapshot = params.session?.snapshot;
  if (
    !params.annotations.freshness &&
    previousSnapshot &&
    hasSameSnapshotPresentation(previousSnapshot, params.snapshot) &&
    isRecentSnapshot(previousSnapshot, params.capturedAt, params.runtimeNow) &&
    isLikelyStaleSnapshotDrop(previousSnapshot.nodes.length, params.snapshot.nodes.length)
  ) {
    return STALE_SNAPSHOT_DROP_WARNING;
  }
  return undefined;
}

function hasSameSnapshotPresentation(
  previousSnapshot: Pick<SnapshotState, 'presentationKey'>,
  snapshot: Pick<SnapshotState, 'presentationKey'>,
): boolean {
  if (previousSnapshot.presentationKey === undefined || snapshot.presentationKey === undefined) {
    return true;
  }
  return previousSnapshot.presentationKey === snapshot.presentationKey;
}

function isRecentSnapshot(
  previousSnapshot: Pick<SnapshotState, 'createdAt'>,
  capturedAt: number,
  runtimeNow: number,
): boolean {
  return [capturedAt, runtimeNow].some((timestamp) => {
    const elapsed = timestamp - previousSnapshot.createdAt;
    return elapsed >= 0 && elapsed <= 2_000;
  });
}

const STALE_SNAPSHOT_DROP_WARNING =
  'Recent snapshots dropped sharply in node count, which suggests stale or mid-transition UI. Use screenshot as visual truth, wait briefly, then re-snapshot once.';

function formatFreshnessWarnings(
  freshness: BackendSnapshotResult['freshness'],
  backend: SnapshotState['backend'],
): string[] {
  if (!freshness?.staleAfterRetries || backend !== 'android') return [];
  if (freshness.reason === 'stuck-route') {
    return [
      `Recent ${freshness.action} was followed by a nearly identical snapshot after ${freshness.retryCount} automatic retr${freshness.retryCount === 1 ? 'y' : 'ies'}. If you expected navigation or submit, the tree may still be stale. Use screenshot as visual truth, wait briefly, then re-snapshot once.`,
    ];
  }
  return freshness.reason === 'sharp-drop' ? [STALE_SNAPSHOT_DROP_WARNING] : [];
}
