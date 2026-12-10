import type { TouchReceiverTarget, TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type { SnapshotRuntimeExecution } from '@agent-device/contracts/snapshot-runtime';
import type { TouchRuntimeOperations } from '@agent-device/contracts/touch-runtime';
import type { SessionState } from '../core/session-state.ts';

/** The owner's touch receiver read in the session's app scope. A read that fails is unknown. */
export async function probeIosTouchReceiver(params: {
  session: SessionState;
  target: TouchReceiverTarget;
  readTouchReceiver: TouchRuntimeOperations['readTouchReceiver'];
  execution: SnapshotRuntimeExecution;
  signal?: AbortSignal;
}): Promise<TouchReceiverVerdict> {
  const { session, target, readTouchReceiver, execution, signal } = params;
  try {
    return await readTouchReceiver({
      target,
      ...(signal ? { signal } : {}),
      ...(session.appBundleId === undefined ? {} : { appBundleId: session.appBundleId }),
      execution,
    });
  } catch {
    return { kind: 'unknown' };
  }
}
