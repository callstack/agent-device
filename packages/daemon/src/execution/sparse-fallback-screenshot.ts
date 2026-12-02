import { admittedArtifactOwner, commitProducedOutput } from '../resources/artifact-tracking.ts';
import type { DaemonArtifact } from '@agent-device/kernel/contracts';
import type { DeviceRotation } from '@agent-device/contracts/device';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import type { SnapshotQualityVerdict } from '@agent-device/kernel/snapshot';
import { isSparseSnapshotQualityVerdict } from '@agent-device/capture-kit/snapshot-quality-verdict';
import { contextFromFlags } from '../core/context.ts';
import { captureScreenshotArtifact } from './screenshot-runtime.ts';
import {
  resolveBoundScreenshotRuntime,
  type ScreenshotRuntimeBindings,
} from './screenshot-runtime-binding.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';

export type SparseFallbackScreenshot = {
  path: string;
  artifact: DaemonArtifact;
};

/**
 * A sparse verdict means no backend could read the tree while the screen itself still
 * renders, so the remedy the verdict already prints — use a screenshot as visual truth —
 * is the caller's guaranteed next command. Taking the shot here spends it once, on the
 * one path where it is never speculative, instead of charging the caller a second round
 * trip to obey advice we authored.
 *
 * Deliberately hung off the user-facing `snapshot` dispatch, and skipped for internal
 * observations: selector resolution, settle, and wait polling capture through
 * `captureSnapshot` directly rather than through this runtime command, so a wait polling
 * an unreadable screen cannot turn into a screenshot per poll.
 */
export async function captureSparseFallbackScreenshot(
  params: {
    createCommandSurface: CreateDaemonCommandSurface;
    req: DaemonRequest;
    session: SessionState | undefined;
    sessionName: string;
    logPath: string;
    verdict: SnapshotQualityVerdict | undefined;
  } & ScreenshotRuntimeBindings,
): Promise<SparseFallbackScreenshot | undefined> {
  const session = params.session;
  if (!session) return undefined;
  if (!isSparseSnapshotQualityVerdict(params.verdict)) return undefined;
  if (params.req.internal?.observationOnly === true) return undefined;

  const captured = await captureFallbackScreenshot({ ...params, session });
  if (captured === undefined) return undefined;
  const { path, displayRotation } = captured;
  const owner = admittedArtifactOwner(params.req);
  return {
    path,
    artifact: commitProducedOutput(
      {
        artifactPath: path,
        artifactType: 'screenshot',
        fileName: 'snapshot-fallback.png',
        displayRotation,
      },
      owner,
      { field: 'fallbackScreenshotPath', fileName: 'snapshot-fallback.png' },
    ),
  };
}

async function captureFallbackScreenshot(
  params: {
    createCommandSurface: CreateDaemonCommandSurface;
    req: DaemonRequest;
    session: SessionState;
    sessionName: string;
    logPath: string;
  } & ScreenshotRuntimeBindings,
): Promise<Readonly<{ path: string; displayRotation?: DeviceRotation }> | undefined> {
  const { req, session } = params;
  try {
    const capture = await resolveBoundScreenshotRuntime({
      device: session.device,
      overlayRefs: false,
      inspectFacts: params.inspectFacts,
      platformServices: params.platformServices,
      bindDevice: params.bindDevice,
    });
    // A target that cannot capture pixels owes the caller nothing here: the sparse verdict's own
    // warning still carries the manual remedy.
    if (!capture.ok) return undefined;
    const data = await captureScreenshotArtifact({
      createCommandSurface: params.createCommandSurface,
      session,
      sessionName: params.sessionName,
      // No caller-supplied destination: the screenshot artifact adapter mints a temp
      // path, so the fallback never writes where an explicit `--out` would have.
      captureScreenshot: capture.runtime.captureScreenshot,
      dispatchContext: contextFromFlags(
        params.logPath,
        // The request's own flags carry the toolchain selection (xctestrun file,
        // derived data, verbosity) this dispatch needs; snapshot-shaped flags are
        // inert for a screenshot.
        req.flags,
        session.appBundleId,
        session.trace?.outPath,
        req.meta?.requestId,
        req.meta,
      ),
    });
    return data;
  } catch {
    // A convenience on an already-degraded path. The sparse verdict's own warning still
    // carries the manual remedy, so a failed fallback must not fail the snapshot the
    // caller actually asked for.
    return undefined;
  }
}
