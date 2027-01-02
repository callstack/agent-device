import type { TouchReceiverTarget, TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type { ReadTouchReceiverRuntimeOperations } from '@agent-device/contracts/selector-observation-runtime';
import type { SnapshotRuntimeExecution } from '@agent-device/contracts/snapshot-runtime';
import type { SessionState } from '../core/session-state.ts';

export async function probeIosTouchReceiver(params: {
  session: SessionState;
  target: TouchReceiverTarget;
  readTouchReceiver: ReadTouchReceiverRuntimeOperations['readTouchReceiver'];
  execution: SnapshotRuntimeExecution;
  signal?: AbortSignal;
}): Promise<TouchReceiverVerdict> {
  const { session, target, readTouchReceiver, execution, signal } = params;
  try {
    return await readTouchReceiver({
      target,
      ...(signal ? { signal } : {}),
      ...(session.appBundleId === undefined
        ? {}
        : { options: { appBundleId: session.appBundleId } }),
      execution,
    });
  } catch {
    return { kind: 'unknown' };
  }
}
