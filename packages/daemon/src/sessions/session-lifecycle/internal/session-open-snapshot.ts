import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import {
  normalizeError,
  type NormalizedError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { openSnapshotFailureUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import { dispatchSnapshotViaRuntime } from '../../snapshot-runtime.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { isTvOsDevice } from '@agent-device/kernel/device';
import { readResponseWarnings } from '@agent-device/kernel/success-text';

const OPEN_SNAPSHOT_REASONS = {
  // The initial snapshot failed and the platform confirmed the app is no longer running. The session remains open.
  exited: { reason: 'app_exited_after_launch' },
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

  let failure: NormalizedError;
  try {
    const snapshotResponse = await dispatchSnapshotViaRuntime({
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
    if (snapshotResponse.ok)
      return { ok: true, data: { ...openResponse.data, snapshot: snapshotResponse.data } };
    failure = snapshotResponse.error;
  } catch (error) {
    failure = normalizeError(error);
  }
  const hint = await confirmedExitHint(params, openResponse.data);
  return openWithInitialSnapshotFailure(openResponse.data, failure, hint);
}

async function confirmedExitHint(
  { ref, sessionStore, req, bindDevice }: OpenSnapshotParams,
  data: Record<string, unknown> | undefined,
): Promise<string | undefined> {
  const session = sessionStore.resolveCurrent(ref);
  if (!session?.appBundleId || !data || session.appBundleId !== data.appBundleId) return;
  const { appBundleId } = session;
  // A URL may still be awaiting confirmation or may have opened an app other than the session app.
  if (
    data.launchConfirmation === 'unanswered' ||
    data.launchConfirmationProbeFailure ||
    session.appProvenance ||
    (session.surface && session.surface !== 'app') ||
    isDeepLinkTarget(req.positionals?.[0] ?? '')
  )
    return;
  try {
    const { operations, facts } = await bindDevice(session.device, openSnapshotFailureUse);
    const state = await operations.appState?.({ appBundleId });
    if (
      state?.applicationState !== 'notRunning' ||
      sessionStore.resolveCurrent(ref)?.appBundleId !== appBundleId
    )
      return;

    const target =
      typeof data.session === 'string' && data.session !== 'default'
        ? ` --session ${shellQuoteIfNeeded(data.session)}`
        : '';
    if (facts.pullDebugCrashes.available) return `Run agent-device debug crashes${target}`;
    if (facts.appLogInspect.available && facts.appLogDoctor.available)
      return `Check the device crash reports and run agent-device logs doctor${target}`;
    return 'Check the device crash reports for this app.';
  } catch {
    // State reads are best effort. A lost runner cannot establish that the app exited.
    return;
  }
}

function openWithInitialSnapshotFailure(
  openData: Record<string, unknown> | undefined,
  error: NormalizedError,
  exitHint: string | undefined,
): DaemonResponse {
  const initialSnapshotError = exitHint
    ? {
        ...error,
        hint: exitHint,
        details: {
          ...error.details,
          ...(error.details?.reason ? { snapshotReason: error.details.reason } : {}),
          reason: OPEN_SNAPSHOT_REASONS.exited.reason,
        },
      }
    : error;
  return {
    ok: true,
    data: {
      ...openData,
      warnings: [
        ...readResponseWarnings(openData),
        exitHint
          ? `The session is open, but the app exited after launch. ${exitHint}`
          : `The session is open, but the initial interactive snapshot failed (${error.code}: ${error.message}). Run: agent-device snapshot -i`,
      ],
      initialSnapshotError,
    },
  };
}
