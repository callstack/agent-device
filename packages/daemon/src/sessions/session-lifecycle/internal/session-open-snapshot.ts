import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import {
  normalizeError,
  type NormalizedError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { readSerializedSnapshotCaptureAnnotations } from '@agent-device/contracts/capture';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { openSnapshotFailureUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type { OpenApplicationOutcome } from '@agent-device/contracts/application-lifecycle-runtime';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import { dispatchSnapshotViaRuntime } from '../../snapshot-runtime.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { getRequestDeadlineMs } from '@agent-device/host-kit/request';
import { isTvOsDevice } from '@agent-device/kernel/device';
import { readResponseWarnings } from '@agent-device/kernel/success-text';

const OPEN_SNAPSHOT_REASONS = {
  // The initial snapshot failed or did not show the app, and the platform confirmed that the app exited. The session remains open.
  exited: { reason: 'app_exited_after_launch' },
  // The initial snapshot failed or showed only an Android system surface because the device screen is locked. The session remains open.
  deviceLocked: { reason: 'device_locked' },
} as const satisfies ReasonTable<'open'>;

/**
 * Whether an open returns its first interactive snapshot. An open that names an app, a URL, a
 * surface, or a relaunch of the session app produces a screen the caller acts on next. An open with
 * no target is device and session setup (a device claim, web's blank page), so it captures nothing.
 * `--no-snapshot` (`snapshot: false`) opts out for callers that discard the tree.
 */
export function openComposesInitialSnapshot(req: DaemonRequest): boolean {
  if (req.flags?.snapshot === false) return false;
  return Boolean(req.positionals?.[0] || req.flags?.surface || req.flags?.relaunch);
}

type OpenSnapshotParams = {
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  ref: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  openResponse: DaemonResponse;
  launchedAtMs: number | undefined;
  launchedPid?: number;
  /** The launch already proved how it ended, so the exit needs no state read. */
  endedBy?: OpenApplicationOutcome['endedBy'];
  inspectFacts: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice: BindDeviceRuntime;
};

/** Use the same ref-issuing path as snapshot -i. A failed capture must preserve the open session (#1670). */
export async function composeOpenWithInitialSnapshot(
  params: OpenSnapshotParams,
): Promise<DaemonResponse> {
  const { req, ref, logPath, sessionStore, openResponse } = params;
  if (!openResponse.ok) return openResponse;
  // A snapshot can launch the stopped target without its URL while PineBoard is still presenting.
  if (openResponse.data?.launchConfirmationProbeFailure && isTvOsDevice(ref.session.device)) {
    return openResponse;
  }

  let snapshotResponse: DaemonResponse;
  try {
    snapshotResponse = await dispatchSnapshotViaRuntime({
      createCommandSurface: params.createCommandSurface,
      req: {
        ...req,
        command: 'snapshot',
        positionals: [],
        // The promised composition IS `snapshot -i`: the CLI maps `-i` to
        // `snapshotInteractiveOnly` (flag-definitions-workflow.ts), which is the
        // key the snapshot runtime reads as `interactiveOnly`.
        flags: { ...req.flags, snapshotInteractiveOnly: true, noRecord: true },
      },
      sessionName: ref.address,
      sessionRef: ref,
      logPath,
      sessionStore,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
  } catch (error) {
    snapshotResponse = { ok: false, error: normalizeError(error) };
  }
  if (snapshotResponse.ok) {
    return openWithCapturedSnapshot(params, openResponse.data, snapshotResponse.data);
  }
  const cause = await inspectOpenSnapshotCause(params, openResponse.data, {
    checkLockScreen: true,
  });
  return openWithInitialSnapshotFailure(openResponse.data, snapshotResponse.error, cause);
}

type OpenSnapshotCause =
  | { kind: 'exited'; hint: string | undefined; exitReason: string | undefined }
  | { kind: 'device-locked'; hint: string };

async function openWithCapturedSnapshot(
  params: OpenSnapshotParams,
  openData: Record<string, unknown> | undefined,
  snapshot: Record<string, unknown> | undefined,
): Promise<DaemonResponse> {
  if (snapshot && lacksOpenedAndroidApp(snapshot, params.ref.session.appBundleId)) {
    const checkLockScreen = isAndroidSystemSurfaceOnly(snapshot);
    const cause = await inspectOpenSnapshotCause(params, openData, { checkLockScreen });
    if (cause) {
      const message =
        cause.kind === 'device-locked'
          ? 'The device screen is locked, so the initial interactive snapshot does not show the app.'
          : 'The app exited, so the initial interactive snapshot does not show it.';
      return openWithInitialSnapshotFailure(
        openData,
        {
          code: 'COMMAND_FAILED',
          message,
        },
        cause,
      );
    }
  }
  return { ok: true, data: { ...openData, snapshot } };
}

function lacksOpenedAndroidApp(
  snapshot: Record<string, unknown>,
  appBundleId: string | undefined,
): boolean {
  const { androidSnapshot } = readSerializedSnapshotCaptureAnnotations(snapshot);
  if (!androidSnapshot || androidSnapshot.foregroundWindowPackage === appBundleId) return false;
  const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  return !nodes.some((node: { bundleId?: unknown }) => node.bundleId === appBundleId);
}

function isAndroidSystemSurfaceOnly(snapshot: Record<string, unknown>): boolean {
  return (
    readSerializedSnapshotCaptureAnnotations(snapshot).androidSnapshot?.systemSurfaceOnly === true
  );
}

async function inspectOpenSnapshotCause(
  { ref, req, bindDevice, launchedAtMs, launchedPid, endedBy }: OpenSnapshotParams,
  data: Record<string, unknown> | undefined,
  options: Readonly<{ checkLockScreen: boolean }>,
): Promise<OpenSnapshotCause | undefined> {
  const session = ref.session;
  const canCheckExit = Boolean(
    session.appBundleId &&
    data &&
    session.appBundleId === data.appBundleId &&
    !hasUnresolvedAppTarget(ref, req, data) &&
    // Only an owner that reports the launch can confirm how it ended on Android.
    (session.device.platform !== 'android' || launchedAtMs !== undefined || endedBy),
  );
  const canCheckLockScreen = options.checkLockScreen && session.device.platform === 'android';
  if (!canCheckExit && !canCheckLockScreen) return;
  try {
    const { operations, facts } = await bindDevice(session.device, openSnapshotFailureUse);
    if (canCheckExit) {
      const appBundleId = session.appBundleId!;
      const requestDeadlineAtMs = getRequestDeadlineMs(req.meta?.requestId);
      const input = { appBundleId, launchedAtMs, launchedPid, requestDeadlineAtMs };
      const state = endedBy ? undefined : await operations.appState?.(input).catch(() => undefined);
      if (endedBy || state?.applicationState === 'notRunning') {
        return {
          kind: 'exited',
          exitReason: state?.exitReason,
          hint: exitEvidenceHint(
            ref.address,
            appBundleId,
            facts.pullDebugCrashes.available,
            facts.appLogStart.available,
          ),
        };
      }
    }
    if (
      canCheckLockScreen &&
      (await operations.lockScreenStatus?.({}).catch(() => undefined)) === 'locked'
    ) {
      return {
        kind: 'device-locked',
        hint: `Run agent-device lock-screen unlock --session ${shellQuoteIfNeeded(ref.address)}`,
      };
    }
  } catch {
    // State reads are best effort. A lost runner cannot establish why the snapshot failed.
    return;
  }
}

// A URL may still be awaiting confirmation or may have opened an app other than the session app.
function hasUnresolvedAppTarget(
  ref: SessionRef,
  req: DaemonRequest,
  data: Record<string, unknown>,
): boolean {
  const session = ref.session;
  return Boolean(
    data.launchConfirmation === 'unanswered' ||
    data.launchConfirmationProbeFailure ||
    session.appProvenance ||
    (session.surface && session.surface !== 'app') ||
    isDeepLinkTarget(req.positionals?.[0] ?? ''),
  );
}

function exitEvidenceHint(
  address: string,
  appBundleId: string,
  canPullCrashes: boolean,
  canStartLogs: boolean,
): string | undefined {
  const target = ` --session ${shellQuoteIfNeeded(address)}`;
  if (canPullCrashes) return `Run agent-device debug crashes${target}`;
  if (!canStartLogs) return;
  const app = shellQuoteIfNeeded(appBundleId);
  return `Run agent-device logs clear --restart${target}, then agent-device open ${app} --relaunch${target}, then agent-device logs path${target} (or agent-device logs read${target} for a remote daemon).`;
}

function openWithInitialSnapshotFailure(
  openData: Record<string, unknown> | undefined,
  error: NormalizedError,
  cause: OpenSnapshotCause | undefined,
): DaemonResponse {
  if (!cause) {
    return {
      ok: true,
      data: {
        ...openData,
        warnings: [
          ...readResponseWarnings(openData),
          `The session is open, but the initial interactive snapshot failed (${error.code}: ${error.message}). Run: agent-device snapshot -i`,
        ],
        initialSnapshotError: error,
      },
    };
  }
  const snapshotReason = error.details?.reason ? { snapshotReason: error.details.reason } : {};
  if (cause.kind === 'device-locked') {
    return {
      ok: true,
      data: {
        ...openData,
        warnings: [
          ...readResponseWarnings(openData),
          `The session is open, but the device screen is locked. ${cause.hint}`,
        ],
        initialSnapshotError: {
          ...error,
          hint: cause.hint,
          details: {
            ...error.details,
            ...snapshotReason,
            reason: OPEN_SNAPSHOT_REASONS.deviceLocked.reason,
          },
        },
      },
    };
  }
  const exitDetail = cause.exitReason ? `: ${cause.exitReason.replace(/\.$/, '')}` : '';
  return {
    ok: true,
    data: {
      ...openData,
      warnings: [
        ...readResponseWarnings(openData),
        [`The session is open, but the app exited after launch${exitDetail}.`, cause.hint]
          .filter(Boolean)
          .join(' '),
      ],
      initialSnapshotError: {
        ...error,
        hint: cause.hint,
        details: {
          ...error.details,
          ...snapshotReason,
          reason: OPEN_SNAPSHOT_REASONS.exited.reason,
          ...(cause.exitReason ? { exitReason: cause.exitReason } : {}),
        },
      },
    },
  };
}
