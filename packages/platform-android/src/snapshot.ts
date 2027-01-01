import {
  AppError,
  normalizeError,
  toAppErrorCode,
  type NormalizedError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import path from 'node:path';
import { isPositiveFiniteRect, unionRects } from '@agent-device/kernel/rect';
import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import type { SnapshotOptions as InteractorSnapshotOptions } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  attachRefs,
  type HiddenContentHint,
  type RawSnapshotNode,
  type Rect,
  type SnapshotKeyboardBandFact,
  type SnapshotOptions,
  type SnapshotViewportSize,
} from '@agent-device/kernel/snapshot';
import { deriveMobileSnapshotHiddenContentHints } from '@agent-device/capture-kit/mobile-snapshot-semantics';
import { findProjectRoot, readVersion } from '@agent-device/host-kit/version';
import {
  buildUiHierarchySnapshot,
  androidUiHierarchyEntries,
  parseUiHierarchyTree,
  type AndroidBuiltSnapshot,
  type AndroidUiHierarchySnapshotOptions,
  type AndroidUiHierarchy,
} from './ui-hierarchy.ts';
import { buildAndroidSnapshotClickabilityEvidence } from './snapshot-clickability.ts';
import { resolveAndroidAdbProvider, type AndroidAdbProvider } from './adb-executor.ts';
import { sleep } from './adb.ts';
import {
  buildAndroidSnapshotHelperCaptureOptions,
  formatAndroidSnapshotHelperFailureReason,
} from './snapshot-helper-capture.ts';
import {
  ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS,
  ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS,
  type AndroidHelperSessionScope,
  type AndroidSnapshotHelperCaptureOptions,
  type AndroidSnapshotHelperTransport,
} from './snapshot-helper-types.ts';
import {
  captureAndroidSnapshotWithHelper,
  forgetAndroidSnapshotHelperInstall,
  type AndroidAdbExecutor,
  type AndroidSnapshotHelperArtifact,
  type AndroidSnapshotHelperInstallResult,
  type AndroidSnapshotHelperOutput,
} from './snapshot-helper.ts';
import {
  acquireAndroidSnapshotHelperSession,
  isAndroidHelperBorrowed,
  rejectAndroidHelperContent,
  resolveAndroidSnapshotHelperCaptureOwnership,
  runAndroidHelperOneShot,
  runAndroidHelperOperation,
  type AndroidSnapshotHelperSessionAcquisition,
} from './snapshot-helper-session-lifecycle.ts';
import { captureFromAndroidSnapshotHelperSession } from './snapshot-helper-session.ts';
import { isAndroidSnapshotHelperSessionGenerationChanged } from './snapshot-helper-session-protocol.ts';
import {
  createAndroidHelperInstallStep,
  isAndroidSnapshotHelperNotCurrentError,
  type AndroidSnapshotHelperInstallCheck,
} from './snapshot-helper-install.ts';
import {
  isAndroidHelperAdmissionRevoked,
  isAndroidSnapshotHelperRuntimeOccupiedError,
  getAndroidSnapshotHelperSessionDeviceKey,
} from './snapshot-helper-retirement.ts';
import { requireAndroidAdbHost } from './adb-host.ts';
import { parseAndroidSnapshotHelperManifest } from './snapshot-helper-artifact.ts';
import type {
  AndroidSnapshotBackendMetadata,
  AndroidUiHierarchyCapture,
  AndroidUiHierarchyReply,
} from './snapshot-types.ts';
import {
  classifyAndroidHelperContent,
  type AndroidHelperContentRecoveryDecision,
} from './snapshot-content-recovery.ts';
import {
  type AndroidCaptureFailureReason,
  type AndroidContentRecoveryReason,
  readAndroidCaptureFailureReason,
} from '@agent-device/contracts/android-snapshot-quality';
import {
  captureRetryingRefusedAndroidSnapshotHelperStart,
  resetAndroidSnapshotHelperRuntime,
} from './snapshot-helper-runtime.ts';
import {
  ANDROID_SNAPSHOT_PRESENTATION_DEFAULT_DEADLINE_MS,
  isAndroidSnapshotPresentationFailure,
  type AndroidSnapshotPresentationFailure,
  type AndroidSnapshotPresentationOptions,
} from './snapshot-presentation.ts';
import { ANDROID_WINDOW_TYPE_INPUT_METHOD, readAndroidSiblingOrder } from './ui-hierarchy-node.ts';
import {
  androidSnapshotViewportFromHelperMetadata,
  createAndroidSnapshotCapture,
  type AndroidSnapshotCapture,
} from './snapshot-capture.ts';

const HELPER_INSTALL_TIMEOUT_MS = 30_000;
/**
 * A content verdict means the capture mechanism worked but sampled a screen
 * mid-transition, which resolves on its own within a frame or two. Sampling
 * once turns that instant into a command failure, so re-capture a bounded
 * number of times before reporting the verdict.
 */
const HELPER_CONTENT_CAPTURE_ATTEMPTS = 3;
const HELPER_CONTENT_RECAPTURE_DELAY_MS = 250;
/**
 * No re-capture starts this long after the first attempt did. One attempt can spend a session start,
 * a timed-out session request, and the whole one-shot command budget, so attempts counted alone let
 * a busy screen run a snapshot past the daemon request envelope.
 */
const HELPER_CONTENT_RECAPTURE_WINDOW_MS = 10_000;
const SNAPSHOT_HELPER_READ_REASONS = {
  // The shared helper cannot answer this read; only its owner can replace it.
  sessionUnavailable: { reason: 'android-snapshot-helper-session-unavailable' },
} as const satisfies ReasonTable<'android snapshot helper read'>;

/**
 * The diagnostic phase of a capture through the snapshot helper's persistent session. Its
 * `data.transport` names the session transport, and `data.answered` is false when the session
 * returned no capture (off, backed off, failed to start, or retired) and a one-shot capture follows.
 */
export const ANDROID_SNAPSHOT_HELPER_SESSION_CAPTURE_PHASE =
  'android_snapshot_helper_session_capture';
/**
 * The diagnostic phase of a one-shot `am instrument` snapshot helper capture. Its `data.transport`
 * names the instrumentation transport.
 */
export const ANDROID_SNAPSHOT_HELPER_CAPTURE_PHASE = 'android_snapshot_helper_capture';

export type AndroidSnapshotOptions = SnapshotOptions & {
  idleWait?: AndroidSnapshotHelperCaptureOptions['idleWait'];
  appBundleId?: string;
  signal?: AbortSignal;
  helperArtifact?: AndroidSnapshotHelperArtifact;
  helperSessionScope?: AndroidHelperSessionScope;
  /** The interactor contract's one-off read: no install, no re-capture after `settleBy`, no kept session without `keepHost`. */
  transient?: InteractorSnapshotOptions['transient'];
  helperAdb?: AndroidAdbExecutor | AndroidAdbProvider;
  includeHiddenContentHints?: boolean;
  keepVerticalScrollers?: true;
  androidPresentation?: AndroidSnapshotPresentationOptions;
};

export async function snapshotAndroid(
  device: DeviceInfo,
  options: AndroidSnapshotOptions = {},
): Promise<AndroidSnapshotCapture> {
  const capture = await captureAndroidUiHierarchy(device, options);
  // The one place Android answers the viewport question (#3182): the helper's own display read,
  // through the shared guard, so both the healthy and the presentation-failed capture below publish
  // the same box the tree was measured against, and a display the helper could not address stays
  // absent rather than becoming a zero.
  const viewport = androidSnapshotViewportFromHelperMetadata(capture.helperMetadata);
  const tree = parseUiHierarchyTree(capture.entries);
  const androidSnapshot = withOcclusionScanDisclosure(capture.metadata, tree);
  const keyboard = androidSnapshotKeyboardFromTree(tree, capture.metadata);
  const presentationOptions: AndroidUiHierarchySnapshotOptions = {
    ...options,
    androidPresentation: {
      ...options.androidPresentation,
      deadlineAtMs:
        options.androidPresentation?.deadlineAtMs ??
        Date.now() + ANDROID_SNAPSHOT_PRESENTATION_DEFAULT_DEADLINE_MS,
    },
  };

  try {
    const built = buildUiHierarchySnapshot(tree, undefined, presentationOptions);
    const truncated = mergeAndroidSnapshotTruncation(built.truncated, capture.metadata);
    if (options.interactiveOnly && options.includeHiddenContentHints !== false) {
      applyHiddenContentHintsToInteractiveSnapshot({
        options: presentationOptions,
        tree,
        entries: capture.entries,
        interactiveSnapshot: built,
      });
    }
    const { sourceNodes: _sourceNodes, occlusionContext, ...snapshot } = built;
    const result = {
      ...snapshot,
      ...androidSnapshotTruncationFields(truncated),
      androidSnapshot,
      quality: { state: 'healthy', backend: 'android-helper' } as const,
      keyboard,
      ...(viewport ? { viewport } : {}),
    };
    return createAndroidSnapshotCapture(result, {
      clickability: buildAndroidSnapshotClickabilityEvidence(built),
      occlusionContext,
      screenReaderOrder: async () => {
        const { buildAndroidScreenReaderOrderEvidence } =
          await import('./snapshot-screen-reader-order.ts');
        return buildAndroidScreenReaderOrderEvidence(tree, built);
      },
    });
  } catch (error) {
    if (!isAndroidSnapshotPresentationFailure(error)) throw error;
    return attachAndroidPresentationFailureEvidence({
      failure: error,
      androidSnapshot,
      keyboard,
      ...(viewport ? { viewport } : {}),
    });
  }
}

function attachAndroidPresentationFailureEvidence(params: {
  failure: AndroidSnapshotPresentationFailure;
  androidSnapshot: AndroidSnapshotBackendMetadata;
  keyboard: SnapshotKeyboardBandFact;
  viewport?: SnapshotViewportSize;
}): AndroidSnapshotCapture {
  return createAndroidSnapshotCapture(
    {
      nodes: [],
      truncated: true,
      analysis: params.failure.analysis ?? { rawNodeCount: 0, maxDepth: 0 },
      androidSnapshot: {
        ...params.androidSnapshot,
        presentationFailure: {
          phase: params.failure.details.phase,
          workUnits: params.failure.details.workUnits,
          ...(params.failure.details.maxWorkUnits !== undefined
            ? { maxWorkUnits: params.failure.details.maxWorkUnits }
            : {}),
        },
      },
      quality: {
        state: 'sparse',
        backend: 'android-helper',
        reason: params.failure.message,
        reasonCode: params.failure.qualityReasonCode,
      },
      keyboard: params.keyboard,
      ...(params.viewport ? { viewport: params.viewport } : {}),
    },
    {
      clickability: {
        kind: 'exact',
        provider: 'android-helper',
        clickableByNodeIndex: new Map(),
        longClickableByNodeIndex: new Map(),
      },
    },
  );
}

function mergeAndroidSnapshotTruncation(
  snapshotTruncated: boolean | undefined,
  metadata: AndroidSnapshotBackendMetadata,
): boolean | undefined {
  return snapshotTruncated === true || metadata.helperTruncated === true ? true : snapshotTruncated;
}

function withOcclusionScanDisclosure(
  metadata: AndroidSnapshotBackendMetadata,
  tree: AndroidUiHierarchy,
): AndroidSnapshotBackendMetadata {
  return androidTreeCarriesDrawingOrder(tree) === false
    ? { ...metadata, occlusionScanUnavailable: true }
    : metadata;
}

function androidTreeCarriesDrawingOrder(root: AndroidUiHierarchy): boolean | undefined {
  const pending = [...root.children];
  if (pending.length === 0) return undefined;
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (readAndroidSiblingOrder(node) !== undefined) return true;
    pending.push(...node.children);
  }
  return false;
}

function androidSnapshotTruncationFields(
  truncated: boolean | undefined,
): { truncated: true } | Record<string, never> {
  return truncated === true ? { truncated: true } : {};
}

function applyHiddenContentHintsToInteractiveSnapshot(params: {
  options: AndroidSnapshotOptions;
  tree: AndroidUiHierarchy;
  entries: AndroidUiHierarchyCapture['entries'];
  interactiveSnapshot: AndroidBuiltSnapshot;
}): void {
  if (
    collectExistingHiddenContentHints(params.interactiveSnapshot.nodes).size > 0 ||
    hasAndroidScrollActionAttributes(params.entries)
  ) {
    return;
  }

  const fullSnapshot = buildUiHierarchySnapshot(params.tree, undefined, {
    ...params.options,
    interactiveOnly: false,
  });
  const fullNodes = attachRefs(fullSnapshot.nodes, 'dense', 'android');
  const hints = deriveMobileSnapshotHiddenContentHints(fullNodes);
  applyHiddenContentHintsToInteractiveNodes(hints, fullSnapshot, params.interactiveSnapshot);
}

export async function captureAndroidUiHierarchy(
  device: DeviceInfo,
  options: AndroidSnapshotOptions = {},
): Promise<AndroidUiHierarchyCapture> {
  // Resolved once: the key, the exec and the spawn of this capture all come from this one provider.
  const adbProvider = resolveAndroidAdbProvider(device, options.helperAdb);
  const helperDeviceKey = getAndroidSnapshotHelperSessionDeviceKey(device, adbProvider);
  // Admitted before the artifact resolves, so a reset after this keeps its start unpublished.
  return await runAndroidHelperOperation(async (operation) => {
    const helper = await withDiagnosticTimer(
      'android_snapshot_helper_artifact_resolution',
      async () =>
        await resolveAndroidSnapshotHelperArtifact(
          options.helperArtifact ?? adbProvider.snapshotHelperArtifact,
        ),
    );
    if (!helper.artifact) {
      emitDiagnostic({
        level: 'error',
        phase: 'android_snapshot_helper_unavailable',
        data: { reason: helper.errorReason ?? 'artifact_not_found' },
      });
      throw androidSnapshotHelperUnavailableError(helper.errorReason);
    }
    const { ownsHelperSession, releaseHelperSession } =
      await resolveAndroidSnapshotHelperCaptureOwnership(helperDeviceKey, {
        transient: options.transient !== undefined,
        helperSessionScope: options.helperSessionScope,
      });
    operation.releaseOnExit = releaseHelperSession;
    const capture = await captureAndroidHelperContentWithinWindow({
      device,
      options,
      adb: adbProvider.exec,
      adbProvider,
      artifact: helper.artifact,
      helperDeviceKey,
      ownsHelperSession,
    });
    // A helper that answered is kept, even if it saw only system UI; after a failure the next is new.
    if (options.transient?.keepHost && options.helperSessionScope === 'daemon-session')
      operation.releaseOnExit = false;
    return capture;
  });
}

/**
 * Re-captures unusable content until a capture answers, the attempts run out, or the re-capture
 * window has closed by the time the next attempt would start.
 */
async function captureAndroidHelperContentWithinWindow(params: {
  device: DeviceInfo;
  options: AndroidSnapshotOptions;
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: AndroidSnapshotHelperArtifact;
  helperDeviceKey: string;
  ownsHelperSession: boolean;
}): Promise<AndroidUiHierarchyCapture> {
  const { options } = params;
  const recaptureDeadlineMs = resolveContentRecaptureDeadlineMs(options);
  const canInstall = params.ownsHelperSession && options.transient === undefined;
  const rejectContentUnavailable = async (
    contentRecovery: AndroidHelperContentRecoveryDecision,
    attempts: number,
  ) =>
    await rejectAndroidHelperContentUnavailable({
      contentRecovery,
      attempts,
      helperDeviceKey: params.helperDeviceKey,
      artifact: params.artifact,
      adb: params.adb,
      signal: options.signal,
      retireHelper: canInstall,
      revision: installCheck.revision(),
    });
  const installCheck = createAndroidHelperInstallStep({
    adb: params.adb,
    adbProvider: params.adbProvider,
    artifact: params.artifact,
    deviceKey: params.helperDeviceKey,
    installPolicy: canInstall ? 'missing-or-outdated' : 'current-only',
    command: 'snapshot',
    timeoutMs: HELPER_INSTALL_TIMEOUT_MS,
    signal: options.signal,
  });
  let previousDecision: AndroidHelperContentRecoveryDecision | undefined;
  for (let attempt = 0; ; attempt += 1) {
    if (previousDecision) {
      await delayBeforeContentRecapture(options.signal);
      if (Date.now() >= recaptureDeadlineMs) {
        return await rejectContentUnavailable(previousDecision, attempt);
      }
    }
    const settled = await captureAndroidHelperContentAttempt({
      ...params,
      ownsHelperSession: !isAndroidHelperBorrowed(params.ownsHelperSession),
      installCheck,
      attempt,
      previousContentReason: previousDecision?.reason,
    });
    if (settled.outcome === 'captured') return settled.capture;
    if (attempt + 1 >= HELPER_CONTENT_CAPTURE_ATTEMPTS || Date.now() >= recaptureDeadlineMs) {
      return await rejectContentUnavailable(settled.decision, attempt + 1);
    }
    previousDecision = settled.decision;
  }
}

/** No re-capture starts after this instant: the end of the window, or a transient read's settle-by. */
function resolveContentRecaptureDeadlineMs(options: AndroidSnapshotOptions): number {
  return Math.min(
    Date.now() + HELPER_CONTENT_RECAPTURE_WINDOW_MS,
    options.transient?.settleBy ?? Number.POSITIVE_INFINITY,
  );
}

async function captureAndroidUiHierarchyFromHelper(params: {
  idleWait?: AndroidSnapshotHelperCaptureOptions['idleWait'];
  signal?: AbortSignal;
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: AndroidSnapshotHelperArtifact;
  helperDeviceKey: string;
  ownsHelperSession: boolean;
  installCheck: AndroidSnapshotHelperInstallCheck;
}): Promise<AndroidSnapshotHelperOutput> {
  const { signal, adb, adbProvider, artifact, helperDeviceKey, installCheck } = params;
  const captureOptions = buildAndroidSnapshotHelperCaptureOptions({
    adb,
    adbProvider,
    artifact,
    deviceKey: helperDeviceKey,
    signal,
  });
  captureOptions.idleWait = params.idleWait;
  captureOptions.ownsHelperSession = params.ownsHelperSession;
  let sessionCapture: AndroidSnapshotHelperOutput | undefined;
  // A helper that reached a ready session was started, so a refused start after it is not #4109.
  let sessionReady = false;
  let resetBeforeOneShot = false;
  try {
    await withDiagnosticTimer(
      ANDROID_SNAPSHOT_HELPER_SESSION_CAPTURE_PHASE,
      async () => {
        const acquired = await acquireAndroidSnapshotHelperSession(captureOptions, installCheck);
        sessionReady = acquired !== undefined;
        if (acquired) {
          sessionCapture = await captureOverCurrentSession(acquired, captureOptions, installCheck);
        }
      },
      () => ({
        packageName: artifact.manifest.packageName,
        version: artifact.manifest.version,
        timeoutMs: ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS,
        transport: 'persistent-session' satisfies AndroidSnapshotHelperTransport,
        answered: sessionCapture !== undefined,
      }),
    );
    if (sessionCapture) return sessionCapture;
    if (params.ownsHelperSession === false) {
      throw new AppError('COMMAND_FAILED', 'The active Android helper cannot serve this read.', {
        reason: SNAPSHOT_HELPER_READ_REASONS.sessionUnavailable.reason,
      });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (isAndroidHelperBorrowed(params.ownsHelperSession) || installCheck.failed()) throw error;
    // A reset or a one-shot run would force-stop the generation that replaced this one.
    if (
      isAndroidSnapshotHelperRuntimeOccupiedError(error) ||
      isAndroidHelperAdmissionRevoked(error) ||
      isAndroidSnapshotHelperSessionGenerationChanged(error)
    ) {
      throw error;
    }
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_session_fallback',
      data: { reason: normalizeError(error).message },
    });
    resetBeforeOneShot = true;
  }
  const packageName = artifact.manifest.packageName;
  const reset = () =>
    resetAndroidSnapshotHelperRuntime({ adb, packageName, revision: installCheck.revision() });
  const captureOneShot = async (checkAdmission: () => void) =>
    await withDiagnosticTimer(
      ANDROID_SNAPSHOT_HELPER_CAPTURE_PHASE,
      () => captureAndroidSnapshotWithHelper(captureOptions, installCheck, checkAdmission),
      {
        packageName: artifact.manifest.packageName,
        version: artifact.manifest.version,
        timeoutMs: ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS,
        commandTimeoutMs: ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS,
        transport: 'instrumentation' satisfies AndroidSnapshotHelperTransport,
      },
    );
  return await runAndroidHelperOneShot(
    { deviceKey: helperDeviceKey, adb, command: 'snapshot', ...(signal ? { signal } : {}) },
    async (checkAdmission) => {
      if (resetBeforeOneShot) await reset();
      try {
        return await captureRetryingRefusedAndroidSnapshotHelperStart({
          capture: () => captureOneShot(checkAdmission),
          installCheck,
          sessionReady,
          adb,
          packageName,
          signal,
        });
      } catch (error) {
        if (!signal?.aborted && !installCheck.failed() && !isAndroidHelperAdmissionRevoked(error)) {
          await reset();
        }
        throw error;
      }
    },
  );
}

/** A replaced generation's read retries once, borrowing the session that replaced it. */
async function captureOverCurrentSession(
  acquired: AndroidSnapshotHelperSessionAcquisition,
  options: AndroidSnapshotHelperCaptureOptions,
  installCheck: AndroidSnapshotHelperInstallCheck,
): Promise<AndroidSnapshotHelperOutput | undefined> {
  try {
    return await captureFromAndroidSnapshotHelperSession(acquired, options);
  } catch (error) {
    if (!isAndroidSnapshotHelperSessionGenerationChanged(error)) throw error;
    const borrowed = { ...options, ownsHelperSession: false };
    const current = await acquireAndroidSnapshotHelperSession(borrowed, installCheck).catch(
      (error) => {
        if (isAndroidHelperAdmissionRevoked(error)) throw error;
        return undefined;
      },
    );
    if (!current) throw error;
    return await captureFromAndroidSnapshotHelperSession(current, borrowed).catch(() => {
      throw error;
    });
  }
}

function formatAndroidHelperCaptureResult(
  capture: AndroidSnapshotHelperOutput,
  artifact: AndroidSnapshotHelperArtifact,
  installReason: AndroidSnapshotHelperInstallResult['reason'],
): AndroidUiHierarchyReply {
  return {
    xml: capture.xml,
    helperMetadata: capture.metadata,
    metadata: {
      backend: 'android-helper',
      pixelDensity: capture.metadata.pixelDensity,
      helperVersion: artifact.manifest.version,
      helperApiVersion: capture.metadata.helperApiVersion,
      helperTransport: capture.metadata.transport,
      helperSessionReused: capture.metadata.sessionReused,
      installReason,
      waitForIdleTimeoutMs: capture.metadata.waitForIdleTimeoutMs,
      waitForIdleQuietMs: capture.metadata.waitForIdleQuietMs,
      timeoutMs: capture.metadata.timeoutMs,
      maxDepth: capture.metadata.maxDepth,
      maxNodes: capture.metadata.maxNodes,
      rootPresent: capture.metadata.rootPresent,
      cacheInvalidated: capture.metadata.cacheInvalidated,
      captureMode: capture.metadata.captureMode,
      windowCount: capture.metadata.windowCount,
      missingRootWindowTypes: capture.metadata.missingRootWindowTypes,
      nodeCount: capture.metadata.nodeCount,
      helperTruncated: capture.metadata.truncated,
      elapsedMs: capture.metadata.elapsedMs,
    },
  };
}

type AndroidHelperContentAttempt =
  | { outcome: 'captured'; capture: AndroidUiHierarchyCapture }
  | { outcome: 'unusable'; decision: AndroidHelperContentRecoveryDecision };

async function captureAndroidHelperContentAttempt(params: {
  device: DeviceInfo;
  options: AndroidSnapshotOptions;
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: AndroidSnapshotHelperArtifact;
  helperDeviceKey: string;
  ownsHelperSession: boolean;
  installCheck: ReturnType<typeof createAndroidHelperInstallStep>;
  attempt: number;
  previousContentReason: AndroidContentRecoveryReason | undefined;
}): Promise<AndroidHelperContentAttempt> {
  const { options, adb, adbProvider, artifact, helperDeviceKey, attempt } = params;
  let helperCapture: AndroidUiHierarchyReply;
  try {
    const capture = await captureAndroidUiHierarchyFromHelper({
      idleWait: options.idleWait,
      signal: options.signal,
      adb,
      adbProvider,
      artifact,
      helperDeviceKey,
      ownsHelperSession: params.ownsHelperSession,
      installCheck: params.installCheck,
    });
    const installReason = attempt === 0 ? params.installCheck.firstReason() : 'current';
    helperCapture = formatAndroidHelperCaptureResult(capture, artifact, installReason);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (
      isAndroidSnapshotHelperNotCurrentError(error) ||
      isAndroidHelperAdmissionRevoked(error) ||
      isAndroidSnapshotHelperSessionGenerationChanged(error)
    ) {
      throw error;
    }
    return await rejectAndroidHelperCaptureFailure({
      error,
      helperDeviceKey,
      artifact,
      adb,
      ownsHelperSession: params.ownsHelperSession,
    });
  }

  // Every parsed reply measured the display, even one whose tree is about to be rejected. Loaded
  // here, on the capture path, to keep the module out of this package's eager import closure.
  const { recordDisplayDensity } = await import('@agent-device/host-kit/display-density-scope');
  recordDisplayDensity(params.device.id, helperCapture.metadata.pixelDensity);
  const entries = [...androidUiHierarchyEntries(helperCapture.xml)];
  const content = classifyAndroidHelperContent(entries, helperCapture.metadata, {
    foregroundAppPackage: options.appBundleId,
  });
  if (content.outcome === 'unusable') {
    return { outcome: 'unusable', decision: content.decision };
  }
  // Only content the helper cannot answer with is worth another call. A tree holding just the
  // system surface is an answer, and `systemSurfaceOnly` on the capture is where it is recorded:
  // it travels with the response and becomes the disclosure the caller reads.
  const systemSurfaceOnly = content.outcome === 'system-surface-only';
  if (!systemSurfaceOnly && attempt > 0) {
    emitDiagnostic({
      phase: 'android_snapshot_helper_content_recaptured',
      data: { attempts: attempt + 1, recoveredFromReason: params.previousContentReason },
    });
  }
  return {
    outcome: 'captured',
    capture: {
      entries,
      helperMetadata: helperCapture.helperMetadata,
      metadata: {
        ...helperCapture.metadata,
        ...(systemSurfaceOnly ? { systemSurfaceOnly: true } : {}),
        ...(content.foregroundWindowPackage
          ? { foregroundWindowPackage: content.foregroundWindowPackage }
          : {}),
      },
    },
  };
}

async function delayBeforeContentRecapture(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await sleep(HELPER_CONTENT_RECAPTURE_DELAY_MS);
  signal?.throwIfAborted();
}

async function rejectAndroidHelperContentUnavailable(params: {
  contentRecovery: AndroidHelperContentRecoveryDecision;
  attempts: number;
  helperDeviceKey: string;
  artifact: AndroidSnapshotHelperArtifact;
  adb: AndroidAdbExecutor;
  signal?: AbortSignal;
  /** Only the helper owner may retire it after an unusable capture. */
  retireHelper: boolean;
  revision?: AbortSignal;
}): Promise<never> {
  emitDiagnostic({
    level: 'error',
    phase: 'android_snapshot_helper_content_invalid',
    data: {
      reason: params.contentRecovery.reason,
      failureReason: params.contentRecovery.failureReason,
      attempts: params.attempts,
      ...params.contentRecovery.diagnostics,
    },
  });
  if (params.retireHelper) {
    await rejectAndroidHelperContent({
      revision: params.revision,
      adb: params.adb,
      deviceKey: params.helperDeviceKey,
      packageName: params.artifact.manifest.packageName,
      signal: params.signal,
      cause: params.contentRecovery.failureReason,
    });
  }
  throw androidHelperContentUnavailableError(params.contentRecovery, params.attempts);
}

/** The retriable content verdict a capture reports once its re-captures still see no content. */
export function androidHelperContentUnavailableError(
  contentRecovery: AndroidHelperContentRecoveryDecision,
  attempts: number,
): AppError {
  return new AppError('COMMAND_FAILED', contentRecovery.failureReason, {
    ...contentRecovery.diagnostics,
    androidSnapshotHelperFailureReason: contentRecovery.reason,
    attempts,
    retriable: true,
    hint: 'Retry after the app UI stabilizes. If this persists, capture a screenshot and report the helper diagnostics; agent-device does not substitute a second snapshot engine.',
  });
}

async function rejectAndroidHelperCaptureFailure(params: {
  error: unknown;
  helperDeviceKey: string;
  artifact: AndroidSnapshotHelperArtifact;
  adb: AndroidAdbExecutor;
  ownsHelperSession: boolean;
}): Promise<never> {
  const failureReason = formatAndroidSnapshotHelperFailureReason(params.error);
  if (isAndroidHelperBorrowed(params.ownsHelperSession))
    throw androidSnapshotHelperCaptureError(params.error, failureReason);
  emitDiagnostic({
    level: 'error',
    phase: 'android_snapshot_helper_failed',
    data: {
      reason: failureReason,
      instrumentation: normalizeError(params.error).details?.instrumentation,
    },
  });
  forgetAndroidSnapshotHelperInstall({
    deviceKey: params.helperDeviceKey,
    packageName: params.artifact.manifest.packageName,
    versionCode: params.artifact.manifest.versionCode,
  });
  throw androidSnapshotHelperCaptureError(params.error, failureReason);
}

function androidSnapshotHelperCaptureError(error: unknown, reason: string): AppError {
  const normalized = normalizeError(error);
  const captureFailureReason = androidCaptureFailureReasonOf(normalized);
  return new AppError(
    toAppErrorCode(normalized.code),
    `Android snapshot helper failed: ${reason}`,
    {
      ...normalized.details,
      ...liftedWireFields(normalized),
      androidSnapshotHelperFailureReason: reason,
      ...(captureFailureReason ? { androidCaptureFailureReason: captureFailureReason } : {}),
      hint: androidSnapshotHelperCaptureHint(normalized, captureFailureReason),
    },
    error,
  );
}

/**
 * The typed reason the capture already carries, if its producer named one (#1983).
 *
 * This rewraps rather than reclassifies. `snapshot-capture-failure-reason.ts` decides at the
 * deepest boundary, from machine-defined values — the helper's structured `errorType`, or the
 * SIGKILL exit code — so no message shape is consulted here or below. Rewording helper or
 * wrapper prose cannot change the reason, and prose that merely reads like a timeout does not
 * become one.
 */
function androidCaptureFailureReasonOf(
  normalized: NormalizedError,
): AndroidCaptureFailureReason | undefined {
  return readAndroidCaptureFailureReason(normalized);
}

// The prose is derived from the typed reason rather than deciding alongside it, so rewording a
// hint can never change what a reader concludes about the failure.
function androidSnapshotHelperCaptureHint(
  normalized: NormalizedError,
  captureFailureReason: AndroidCaptureFailureReason | undefined,
): string {
  if (captureFailureReason === 'accessibility-timeout') {
    return 'Android accessibility snapshots can be blocked by busy or continuously changing app UI. Use screenshot as visual truth after this timeout and report the busy UI if it persists.';
  }
  if (normalized.details?.androidSnapshotHelperInstallFailure === true) {
    return [
      normalized.hint,
      'This is a device-side install failure (adb rejection or OEM policy) — the helper artifact itself is present, this is not a missing/unbuilt build.',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return (
    normalized.hint ??
    'Retry once. If the helper still fails, run agent-device doctor and report the diagnostic log; agent-device does not substitute a second snapshot engine.'
  );
}

// normalizeError hoists these wire-contract fields out of details (ADR 0010;
// the complete set stripDiagnosticMeta removes, minus hint, which
// androidSnapshotHelperCaptureHint owns). A rewrap must put every one back so
// upstream diagnostics and typed signals like `retriable` survive.
function liftedWireFields(normalized: NormalizedError): Record<string, string | boolean> {
  const fields: Record<string, string | boolean> = {};
  if (normalized.diagnosticId !== undefined) fields.diagnosticId = normalized.diagnosticId;
  if (normalized.logPath !== undefined) fields.logPath = normalized.logPath;
  if (normalized.retriable !== undefined) fields.retriable = normalized.retriable;
  if (normalized.supportedOn !== undefined) fields.supportedOn = normalized.supportedOn;
  return fields;
}

async function resolveAndroidSnapshotHelperArtifact(
  explicitArtifact?: AndroidSnapshotHelperArtifact,
): Promise<{ artifact?: AndroidSnapshotHelperArtifact; errorReason?: string }> {
  if (explicitArtifact) {
    return { artifact: explicitArtifact };
  }

  const version = readVersion();
  const helperDir = path.join(findProjectRoot(), 'android', 'snapshot-helper', 'dist');
  const manifestPath = path.join(
    helperDir,
    `agent-device-android-snapshot-helper-${version}.manifest.json`,
  );

  try {
    await requireAndroidAdbHost().files.access(manifestPath);
  } catch {
    return {};
  }

  try {
    const manifest = parseAndroidSnapshotHelperManifest(
      JSON.parse(await requireAndroidAdbHost().files.readText(manifestPath)),
    );
    const apkPath = path.join(
      helperDir,
      manifest.assetName ?? `agent-device-android-snapshot-helper-${manifest.version}.apk`,
    );
    await requireAndroidAdbHost().files.access(apkPath);
    return { artifact: { apkPath, manifest } };
  } catch (error) {
    return { errorReason: normalizeError(error).message };
  }
}

function androidSnapshotHelperUnavailableError(errorReason: string | undefined): AppError {
  const reason = errorReason ?? 'the bundled helper artifact was not found';
  return new AppError('COMMAND_FAILED', `Android snapshot helper is unavailable: ${reason}`, {
    androidSnapshotHelperFailureReason: reason,
    hint: 'Run `pnpm build:android` to build the helper dist for a source checkout — the runtime needs android/snapshot-helper/dist/agent-device-android-snapshot-helper-<version>.manifest.json and the .apk it references. Packaged installs ship these via the prepack script; if they are missing from a packaged install, reinstall agent-device.',
  });
}

// The helper emits `can-scroll-*` for exactly the nodes Android reports as scrollable, so their
// absence means nothing on screen scrolls rather than that scroll state is unknown. A true result
// therefore means the hints parsed from those attributes are already authoritative, and callers
// fall back to guessing hidden content from geometry only when the helper reported no scrollable
// node at all.
function hasAndroidScrollActionAttributes(entries: AndroidUiHierarchyCapture['entries']): boolean {
  return entries.some(
    ({ node }) => node.canScrollForward !== undefined || node.canScrollBackward !== undefined,
  );
}

function collectExistingHiddenContentHints(
  nodes: RawSnapshotNode[],
): Map<number, HiddenContentHint> {
  const hintsByIndex = new Map<number, HiddenContentHint>();
  for (const node of nodes) {
    const hint: HiddenContentHint = {};
    if (node.hiddenContentAbove) {
      hint.hiddenContentAbove = true;
    }
    if (node.hiddenContentBelow) {
      hint.hiddenContentBelow = true;
    }
    if (hint.hiddenContentAbove || hint.hiddenContentBelow) {
      hintsByIndex.set(node.index, hint);
    }
  }
  return hintsByIndex;
}

function applyHiddenContentHintsToInteractiveNodes(
  hintsByFullNodeIndex: ReadonlyMap<number, HiddenContentHint>,
  fullSnapshot: AndroidBuiltSnapshot,
  interactiveSnapshot: AndroidBuiltSnapshot,
): void {
  if (hintsByFullNodeIndex.size === 0) {
    return;
  }

  // Both snapshots come from one parsed hierarchy, so source node identity is the stable bridge
  // between full geometry context and the pruned interactive output.
  const interactiveNodesBySource = new Map<AndroidUiHierarchy, RawSnapshotNode>();
  for (const [index, sourceNode] of interactiveSnapshot.sourceNodes.entries()) {
    const node = interactiveSnapshot.nodes[index];
    if (node) {
      interactiveNodesBySource.set(sourceNode, node);
    }
  }

  for (const [fullIndex, hint] of hintsByFullNodeIndex) {
    const sourceNode = fullSnapshot.sourceNodes[fullIndex];
    if (!sourceNode) {
      continue;
    }
    const interactiveNode = interactiveNodesBySource.get(sourceNode);
    if (!interactiveNode) {
      continue;
    }
    if (hint.hiddenContentAbove) {
      interactiveNode.hiddenContentAbove = true;
    }
    if (hint.hiddenContentBelow) {
      interactiveNode.hiddenContentBelow = true;
    }
  }
}

/**
 * The keyboard band an Android capture measured, read from the window roots the helper already
 * captured: each root carries its `AccessibilityWindowInfo` type and screen bounds, so this costs no
 * adb call and the fact is bound to the captured tree (`treeBound`). Bounds are screen pixels, the
 * same space as every node rect.
 *
 * An input method that draws nothing (agent-device's test IME) puts no window on screen and reads as
 * `absent`, and so does an input method window whose bounds parsed to an empty box. One whose bounds
 * did not parse, or parsed to non-finite numbers, was seen but not measured, so the band is
 * unmeasurable even when another input method window did measure. The same holds for an input method
 * window the helper listed but could not serialize because its root read null or threw: the helper
 * names those windows' types in `missingRootWindowTypes`. Absence is only read from a window-list
 * capture: the active-window fallback never saw the window list, a root without window metadata
 * cannot be ruled out as the input method, and a truncated capture may have stopped before it. A
 * helper too old to report `missingRootWindowTypes` is trusted on the roots it serialized.
 *
 * The bounds are the box around the window's touchable region, and a floating keyboard's region is
 * several rects with app content between them, so an input method window whose region the helper
 * read as not rectangular is unmeasurable too: the tap guard then falls back to the tree. Below API
 * 33 the helper cannot read the region, and the bounds are trusted as the band.
 */
export function androidSnapshotKeyboardFromTree(
  tree: AndroidUiHierarchy,
  metadata: Pick<
    AndroidSnapshotBackendMetadata,
    'captureMode' | 'helperTruncated' | 'missingRootWindowTypes'
  >,
): SnapshotKeyboardBandFact {
  const windows = tree.children;
  const inputMethodWindows = windows.filter(
    (window) => window.windowType === ANDROID_WINDOW_TYPE_INPUT_METHOD,
  );
  const inputMethodRects: Rect[] = [];
  for (const { windowRect, windowRegionRect } of inputMethodWindows) {
    if (windowRegionRect === false) {
      return { kind: 'unmeasurable', reason: 'window-region-not-rectangular' };
    }
    if (isPositiveFiniteRect(windowRect)) inputMethodRects.push(windowRect);
    else if (!isEmptyFiniteRect(windowRect)) {
      return { kind: 'unmeasurable', reason: 'window-bounds-unavailable' };
    }
  }
  if (metadata.missingRootWindowTypes?.includes(ANDROID_WINDOW_TYPE_INPUT_METHOD)) {
    return { kind: 'unmeasurable', reason: 'window-root-unavailable' };
  }
  if (inputMethodRects.length > 0) {
    return { kind: 'visible', frame: unionRects(inputMethodRects), treeBound: true };
  }
  if (
    metadata.captureMode !== 'interactive-windows' ||
    windows.some((window) => window.windowType === undefined)
  ) {
    return { kind: 'unmeasurable', reason: 'window-list-unavailable' };
  }
  if (metadata.helperTruncated === true) {
    return { kind: 'unmeasurable', reason: 'capture-truncated' };
  }
  return { kind: 'absent', treeBound: true };
}

function isEmptyFiniteRect(rect: Rect | undefined): boolean {
  if (!rect) return false;
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return false;
  return rect.width === 0 || rect.height === 0;
}
