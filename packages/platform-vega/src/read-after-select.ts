import { sleep } from '@agent-device/host-kit/retry';

/**
 * On the Vega Virtual Device, a Select pressed soon after a page source read, followed by another read soon
 * after the Select, leaves the screen the Select opened out of the toolkit's tree for many seconds while it
 * is on screen. Either read alone does no harm, so only a Select that follows a read holds the next read.
 */
const READ_BEFORE_SELECT_MS = 1_000;
const READ_AFTER_SELECT_MS = 1_000;

const lastReadEndedAt = new Map<string, number>();
const readsHeldUntil = new Map<string, number>();

export function notePageSourceRead(deviceId: string): void {
  lastReadEndedAt.set(deviceId, Date.now());
}

export function noteSelectPressed(
  deviceId: string,
  press: Readonly<{ sentAt: number; releasedAt: number }>,
): void {
  const lastRead = lastReadEndedAt.get(deviceId);
  if (lastRead !== undefined && press.sentAt - lastRead < READ_BEFORE_SELECT_MS) {
    readsHeldUntil.set(deviceId, press.releasedAt + READ_AFTER_SELECT_MS);
  }
}

export async function waitUntilPageSourceReadable(
  deviceId: string,
  signal?: AbortSignal,
): Promise<void> {
  for (
    let heldUntil = readsHeldUntil.get(deviceId);
    heldUntil !== undefined;
    heldUntil = readsHeldUntil.get(deviceId)
  ) {
    const remainingMs = heldUntil - Date.now();
    if (remainingMs > 0) await sleep(remainingMs, signal);
    // why: sleep resolves on a cancel, and a read that never waited out the hold must not consume it
    if (signal?.aborted) return;
    if (readsHeldUntil.get(deviceId) === heldUntil) readsHeldUntil.delete(deviceId);
  }
}
