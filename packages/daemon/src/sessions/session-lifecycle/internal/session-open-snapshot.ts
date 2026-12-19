import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { normalizeError, type NormalizedError } from '@agent-device/kernel/errors';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import { dispatchSnapshotViaRuntime } from '../../snapshot-runtime.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { readResponseWarnings } from '@agent-device/kernel/success-text';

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

/**
 * Once `handleOpenCommand` has opened the session, attach an initial
 * interactive snapshot by delegating to the EXISTING `snapshot` runtime dispatch
 * (`dispatchSnapshotViaRuntime`) — the same ref-issuing, session-store-updating path
 * `agent-device snapshot -i` uses. This is deliberately composition, not a new capture
 * pipeline: refs, snapshot lineage, and ref-frame activation all come from the one
 * capture path already trusted for `snapshot`.
 *
 * #1670 P1: a capture failure must never mask the successful open — the session exists
 * either way, and returning the capture error made a retry of the open fail
 * with "close the current session first". Open success + snapshot failure returns
 * `ok: true` with an explicit `initialSnapshotError` detail and a rendered warning
 * telling the caller the session IS open and how to capture manually.
 */
export async function composeOpenWithInitialSnapshot(params: {
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  ref: SessionRef;
  logPath: string;
  sessionStore: SessionStore;
  openResponse: DaemonResponse;
  urlHandlerUnknown?: true;
  inspectFacts: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  const { req, ref, logPath, sessionStore, openResponse } = params;
  if (!openResponse.ok) return openResponse;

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
    if (!snapshotResponse.ok)
      return openWithInitialSnapshotFailure(openResponse.data, snapshotResponse.error);
    let snapshot = snapshotResponse.data;
    if (params.urlHandlerUnknown && snapshot) {
      // The snapshot header can inherit the previous app from the session kept for close.
      const { appBundleId: _id, appName: _name, ...withoutSessionApp } = snapshot;
      snapshot = withoutSessionApp;
    }
    return {
      ok: true,
      data: { ...openResponse.data, snapshot },
    };
  } catch (error) {
    // The dispatch can also THROW (capture/runner exceptions are rethrown after
    // the runtime's own handling). An escaped rejection would fail the whole
    // open after the session was created — the exact masking this composition
    // exists to prevent — so a thrown capture failure gets the same
    // successful-open contract as a returned one.
    return openWithInitialSnapshotFailure(openResponse.data, normalizeError(error));
  }
}

function openWithInitialSnapshotFailure(
  openData: Record<string, unknown> | undefined,
  error: NormalizedError,
): DaemonResponse {
  return {
    ok: true,
    data: {
      ...openData,
      warnings: [
        ...readResponseWarnings(openData),
        `The session is open, but the initial interactive snapshot failed (${error.code}: ${error.message}). Run: agent-device snapshot -i`,
      ],
      // The FULL error shape (hint/details/diagnosticId/logPath), not a
      // code+message truncation — recovery guidance must survive to the
      // public Node/CLI JSON surfaces.
      initialSnapshotError: error,
    },
  };
}
