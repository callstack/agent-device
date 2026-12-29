import type { DeviceInfo } from '@agent-device/kernel/device';
import { withKeyedLock } from '@agent-device/kernel/keyed-lock';
import { sleep } from '@agent-device/host-kit/retry';
import { normalizeError } from '@agent-device/kernel/errors';
import { emitAndroidAdbDiagnostic, requireAndroidAdbHost } from './adb-host.ts';
import { getAndroidImeHelperDeviceKey } from './ime-helper.ts';
import type { AndroidTestImeFlushRecord } from './ime-recovery-marker.ts';

// Process-lived test-IME ownership state, shared by activation, restore, startup recovery, and
// the emulator kill path.

export type AndroidTestImeOwnership = {
  /** The recovery scope whose lock and marker guard this device's IME. */
  readonly stateDir: string;
  /** A rebind left the helper unconfirmed; text must not reach it before a confirmed rebind. */
  rebindUnconfirmed: boolean;
};

// Android's SettingsProvider persists a setting change asynchronously: `ime set` answers from
// memory and the XML flush follows up to MAX_WRITE_SETTINGS_DELAY_MILLIS later (AOSP
// SettingsState.java, 2020ms cap). A device killed inside that window reboots from the stale
// file, so a restore followed by an immediate `adb emu kill` loses the keyboard on restart.
// The provider exposes no shell flush; holding the kill past the cap is the owning fix. The
// margin past the cap only has to absorb the AtomicFile rename. Exported so tests derive their
// seeded elapsed times and sleep bounds from the window itself, never from a copied number.
export const SETTINGS_PROVIDER_FLUSH_SETTLE_MS = 2_500;

// Each device's newest restore write is a durable flush record in the daemon state dir
// (ime-recovery-marker.ts), so a daemon restart inside the window still holds the kill (#3346).
// Deadlines use the host monotonic clock (AndroidAdbHost.monotonicNowMs), which every process
// on one host boot shares. Skew rule: a wall-clock step cannot shorten a window, in this
// process or the next. A host reboot resets the clock;
// the remaining wait is capped at one window, so a record from an earlier boot over-waits by
// at most SETTINGS_PROVIDER_FLUSH_SETTLE_MS once and is then retired. Expiry rule: a record
// whose deadline has passed costs no wait; the first kill-bound reader retires it, so a
// removed AVD never strands a shutdown.
const androidTestImeFlushRecordLocks = new Map<string, Promise<unknown>>();

function withTestImeFlushRecordLock<T>(
  stateDir: string,
  serial: string,
  task: () => Promise<T>,
): Promise<T> {
  return withKeyedLock(androidTestImeFlushRecordLocks, `${stateDir}:${serial}`, task);
}

// In-flight `ime set` writes, keyed by serial. The provider's window opens when the device
// ACCEPTS the write, but the record exists only after the registrar's finally registers it; a
// kill-bound wait reading records alone would find none and fire adb mid-write. The registrar
// opens the entry before issuing the write and closes it only after that write's record
// registered — every issued emulator `ime set` registers one, whatever the outcome. Only a
// non-emulator restore closes without a record (no flush hazard there). A wait that returned
// just before a write opens cannot be caught by in-process state at all; closing that residue
// needs a lock spanning kill and restore.
const testImePendingRestoreWrites = new Map<string, Set<Promise<void>>>();

/** Opens in-flight tracking for one issued `ime set`; returns the closing function. */
export function beginTestImeRestoreWrite(serial: string): () => void {
  let writes = testImePendingRestoreWrites.get(serial);
  if (!writes) {
    writes = new Set();
    testImePendingRestoreWrites.set(serial, writes);
  }
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  writes.add(settled);
  return () => {
    writes.delete(settled);
    if (writes.size === 0 && testImePendingRestoreWrites.get(serial) === writes) {
      testImePendingRestoreWrites.delete(serial);
    }
    settle();
  };
}

function pendingTestImeRestoreWrite(serial: string): Promise<void> | undefined {
  const writes = testImePendingRestoreWrites.get(serial);
  if (!writes || writes.size === 0) return undefined;
  return Promise.allSettled(writes).then(() => undefined);
}

async function awaitUntilAborted(pending: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await pending;
    return;
  }
  await new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    void pending.then(finish, finish);
  });
}

export type TestImeFlushWait =
  /** No flush deadline existed to wait for. */
  | 'idle'
  /** The newest flush deadline has passed. This does not confirm the restore. */
  | 'covered'
  /** Cancelled first: the caller must skip the kill, and the deadline stays for the next one. */
  | 'aborted';

// Deadlines whose flush record could not be written, keyed by serial. They cannot outlive
// this process, which is the most an unwritable state dir allows.
const unrecordedTestImeFlushDeadlines = new Map<string, number>();

/**
 * Opens a new flush window for an emulator restore, whatever that restore's outcome. A later
 * kill-bound caller waits it out. A failed record write never blocks the restore: it warns and
 * keeps the deadline in this process.
 */
export async function registerTestImeRestore(stateDir: string, serial: string): Promise<void> {
  const host = requireAndroidAdbHost();
  const deadlineMs = host.monotonicNowMs() + SETTINGS_PROVIDER_FLUSH_SETTLE_MS;
  try {
    await withTestImeFlushRecordLock(stateDir, serial, async () => {
      await host.imeFlushRecords.write(stateDir, serial, { deadlineMs });
    });
  } catch (error) {
    unrecordedTestImeFlushDeadlines.set(
      serial,
      Math.max(unrecordedTestImeFlushDeadlines.get(serial) ?? 0, deadlineMs),
    );
    emitAndroidAdbDiagnostic({
      level: 'warn',
      phase: 'android_test_ime_flush_record_write_failed',
      data: { device: serial, stateDir, error: normalizeError(error).message },
    });
  }
}

// Rounds repeat until nothing newer appears: a restore landing (or even ISSUING a write) while
// a round sleeps carries a newer deadline, and this caller owns the kill, so reporting covered
// on an older record would release it inside the newer window — #3318 again.
export async function awaitTestImeFlushWindow(
  stateDir: string,
  serial: string,
  signal?: AbortSignal,
): Promise<TestImeFlushWait> {
  if (signal?.aborted) return 'aborted';
  for (;;) {
    const outcome = await runTestImeFlushRound(stateDir, serial, signal);
    if (outcome === 'extended') continue;
    if (outcome === 'aborted') return outcome;
    const unrecorded = await awaitUnrecordedTestImeFlushDeadline(serial, signal);
    if (unrecorded === 'extended') continue;
    return unrecorded === 'idle' ? outcome : unrecorded;
  }
}

// Sleeps out this process's fallback deadline, then rechecks it. A write opened or a deadline
// moved while sleeping means a newer window, so the caller must run another round.
async function awaitUnrecordedTestImeFlushDeadline(
  serial: string,
  signal?: AbortSignal,
): Promise<TestImeFlushWait | 'extended'> {
  const deadlineMs = unrecordedTestImeFlushDeadlines.get(serial);
  if (deadlineMs === undefined) return 'idle';
  const remainingMs = Math.min(
    deadlineMs - requireAndroidAdbHost().monotonicNowMs(),
    SETTINGS_PROVIDER_FLUSH_SETTLE_MS,
  );
  if (remainingMs > 0) {
    await sleep(remainingMs, signal);
    if (signal?.aborted) return 'aborted';
  }
  if (pendingTestImeRestoreWrite(serial)) return 'extended';
  if (unrecordedTestImeFlushDeadlines.get(serial) !== deadlineMs) return 'extended';
  unrecordedTestImeFlushDeadlines.delete(serial);
  return 'covered';
}

// One round: drain in-flight writes, then sleep out the newest record's remainder and consume
// exactly that record. 'extended' means a newer deadline appeared and another round must run.
async function runTestImeFlushRound(
  stateDir: string,
  serial: string,
  signal?: AbortSignal,
): Promise<TestImeFlushWait | 'extended'> {
  if (!(await quietTestImeRestoreWrites(serial, signal))) return 'aborted';
  const record = await requireAndroidAdbHost().imeFlushRecords.read(stateDir, serial);
  if (record === undefined) return 'idle';
  const remainingMs = Math.min(
    record.deadlineMs - requireAndroidAdbHost().monotonicNowMs(),
    SETTINGS_PROVIDER_FLUSH_SETTLE_MS,
  );
  if (remainingMs > 0) {
    await sleep(remainingMs, signal);
    if (signal?.aborted) return 'aborted';
  }
  return await consumeTestImeFlushRecord(stateDir, serial, record);
}

// True once no `ime set` this process issued is still unregistered. The registrar closes its
// pending entry only after that write's record registered (non-emulator restores register
// none), so a drained, record-less state truly means no window is owed — including one a
// concurrent waiter just retired, which the caller reports as the conservative 'idle'.
async function quietTestImeRestoreWrites(serial: string, signal?: AbortSignal): Promise<boolean> {
  const pending = pendingTestImeRestoreWrite(serial);
  if (!pending) return true;
  await awaitUntilAborted(pending, signal);
  return !signal?.aborted;
}

// Rechecks the record after the wait. Every registration stamps a fresh deadline, so an equal
// deadline is the one waited on; a different deadline or a pending write needs another round.
// Registration takes the same lock so a waiter cannot erase a newer deadline.
async function consumeTestImeFlushRecord(
  stateDir: string,
  serial: string,
  waited: AndroidTestImeFlushRecord,
): Promise<TestImeFlushWait | 'extended'> {
  const records = requireAndroidAdbHost().imeFlushRecords;
  return await withTestImeFlushRecordLock(stateDir, serial, async () => {
    if (pendingTestImeRestoreWrite(serial)) return 'extended';
    const current = await records.read(stateDir, serial);
    if (current !== undefined) {
      if (current.deadlineMs !== waited.deadlineMs) return 'extended';
      await records.clear(stateDir, serial);
      // A write issued during that file I/O registers after this clear; its round drains it.
      if (pendingTestImeRestoreWrite(serial)) return 'extended';
    }
    return 'covered';
  });
}

// Per-daemon-process cache of devices with the test IME active; input-actions.ts reads this to
// route text entry through the broadcast channel.
export const activeTestImeDevices = new Map<string, AndroidTestImeOwnership>();

const androidTestImeRecoveryLocks = new Map<string, Promise<unknown>>();

export function isAndroidTestImeActive(device: DeviceInfo): boolean {
  return activeTestImeDevices.has(getAndroidImeHelperDeviceKey(device));
}

export function getAndroidTestImeOwnership(
  device: DeviceInfo,
): AndroidTestImeOwnership | undefined {
  return activeTestImeDevices.get(getAndroidImeHelperDeviceKey(device));
}

export function withAndroidTestImeRecoveryLock<T>(
  stateDir: string,
  serial: string,
  task: () => Promise<T>,
): Promise<T> {
  return withKeyedLock(androidTestImeRecoveryLocks, `${stateDir}:${serial}`, task);
}

/**
 * @internal Test isolation hook for the active test-IME device set and in-flight restore writes.
 */
export function resetAndroidTestImeActivationCacheForTests(): void {
  activeTestImeDevices.clear();
  testImePendingRestoreWrites.clear();
  unrecordedTestImeFlushDeadlines.clear();
}

/**
 * @internal Test seam to force the active test-IME state for a device.
 */
export function setAndroidTestImeActiveForTests(
  device: DeviceInfo,
  active: boolean,
  stateDir = '/state',
): void {
  const key = getAndroidImeHelperDeviceKey(device);
  if (active) {
    activeTestImeDevices.set(key, { stateDir, rebindUnconfirmed: false });
  } else {
    activeTestImeDevices.delete(key);
  }
}
