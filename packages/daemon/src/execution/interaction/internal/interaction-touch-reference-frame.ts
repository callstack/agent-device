import type { CommandFlags } from '@agent-device/contracts/command';
import type { AndroidObservationAdapter } from '@agent-device/contracts/android-observation';
import { leaseProviderRequiringRuntime } from '@agent-device/contracts/lease-scope';
import type { GestureReferenceFrame } from '@agent-device/contracts/scroll-gesture';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { SessionStore } from '../../../core/session-store.ts';
import { getSnapshotReferenceFrame } from '@agent-device/capture-kit/touch-reference-frame';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import type {
  BoundContextFromFlags,
  CaptureSnapshotForSession,
} from '../../../core/interaction/internal/types.ts';
import { isActiveProviderDevice } from '../../../core/provider-device-admission.ts';

type DirectTouchFrameParams = {
  ref: SessionRef;
  flags: CommandFlags | undefined;
  sessionStore: SessionStore;
  contextFromFlags: BoundContextFromFlags;
  captureSnapshotForSession: CaptureSnapshotForSession;
  observation?: AndroidObservationAdapter;
};

export type PointFrameResolver = () => Promise<GestureReferenceFrame | undefined>;

function readsFrameFromScreen(session: SessionState): boolean {
  return (
    session.device.platform === 'android' &&
    leaseProviderRequiringRuntime(session.lease ?? {}) === undefined &&
    !isActiveProviderDevice(session.device)
  );
}

async function resolveDirectTouchReferenceFrame(
  params: DirectTouchFrameParams,
): Promise<GestureReferenceFrame | undefined> {
  const { ref, flags, sessionStore, contextFromFlags, captureSnapshotForSession, observation } =
    params;
  const session = sessionStore.resolveCurrent(ref);
  if (!session) return undefined;
  const resource = session.screenRecording;
  if (!resource) {
    return undefined;
  }
  if (readsFrameFromScreen(session)) {
    if (!observation) throw new Error('Android observation was not injected into the request');
    const size = await observation.readScreenSize(session.device);
    return { referenceWidth: size.width, referenceHeight: size.height };
  }

  const recording = resource.handle;
  const rememberFrame = (frame: GestureReferenceFrame | undefined) => {
    if (!frame || sessionStore.resolveCurrent(ref)?.screenRecording !== resource) return undefined;
    recording.setTouchReferenceFrame(frame);
    return frame;
  };
  const currentFrame = recording.inspect().touchReferenceFrame;
  if (currentFrame) {
    return currentFrame;
  }

  const snapshotFrame = getSnapshotReferenceFrame(session.snapshot);
  if (snapshotFrame) {
    return rememberFrame(snapshotFrame);
  }

  const snapshot = await captureSnapshotForSession(ref, flags, sessionStore, contextFromFlags, {
    interactiveOnly: true,
  });
  return rememberFrame(getSnapshotReferenceFrame(snapshot));
}

/**
 * Call before the touch; the returned function gives the frame for its payload. Local Android reads
 * the screen size now, because the touch itself can rotate the screen. Other devices use a snapshot
 * frame, and resolve it after the touch.
 */
export async function prepareDirectTouchReferenceFrame(
  session: SessionState,
  params: DirectTouchFrameParams,
): Promise<PointFrameResolver> {
  if (!readsFrameFromScreen(session)) {
    return async () => await resolveDirectTouchReferenceFrameSafely(params);
  }
  const frame = await resolveDirectTouchReferenceFrameSafely(params);
  return async () => frame;
}

export async function resolveDirectTouchReferenceFrameSafely(
  params: DirectTouchFrameParams,
): Promise<GestureReferenceFrame | undefined> {
  try {
    return await resolveDirectTouchReferenceFrame(params);
  } catch (error) {
    const current = params.sessionStore.resolveCurrent(params.ref);
    if (!current) return undefined;
    emitDiagnostic({
      level: 'warn',
      phase: 'touch_reference_frame_resolve_failed',
      data: {
        platform: current.device.platform,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    return undefined;
  }
}
