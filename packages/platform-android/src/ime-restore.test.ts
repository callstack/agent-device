import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';

const sleep = vi.hoisted(() => vi.fn(async (_ms: number, _signal?: AbortSignal) => {}));
vi.mock('@agent-device/host-kit/retry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/retry')>()),
  sleep,
}));

import { bindAndroidAdbHostStub, flushRecordKey } from './adb-host.fixtures.ts';
import { createAndroidShutdownRuntime } from './shutdown/runtime.ts';
import { withAndroidAdbProvider } from './adb-provider-scope.ts';
import {
  restoreAndroidTestIme,
  restoreOrphanedAndroidTestImeOnDaemonStartup,
} from './ime-restore.ts';
import type { AndroidTestImeFlushRecord } from './ime-recovery-marker.ts';
import {
  registerTestImeRestore,
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
  SETTINGS_PROVIDER_FLUSH_SETTLE_MS,
} from './ime-state.ts';
import {
  fakeImeDeviceAdb,
  flushRecordSerials,
  seedRestoreRecord,
  type FakeImeDeviceState,
} from './ime-device.fixtures.ts';

const DEVICE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};
const HELPER_SERVICE =
  'com.callstack.agentdevice.imehelper.v2/com.callstack.agentdevice.imehelper.TestInputMethodService';
const LEGACY_HELPER_SERVICE = 'com.callstack.agentdevice.imehelper/.TestInputMethodService';
const STATE_DIR = '/state';

function stuckDeviceState(): FakeImeDeviceState {
  return {
    settings: new Map([
      ['default_input_method', HELPER_SERVICE],
      ['agent_device_ime_helper_previous_ime', 'com.samsung/.Keyboard'],
    ]),
  };
}

async function restoreWith(state: FakeImeDeviceState, options: { shutdownTarget?: boolean } = {}) {
  return await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(state) },
    { serial: DEVICE.id },
    async () =>
      await restoreAndroidTestIme(DEVICE, {
        stateDir: STATE_DIR,
        shutdownTarget: options.shutdownTarget,
      }),
  );
}

beforeEach(() => {
  resetAndroidTestImeActivationCacheForTests();
  sleep.mockClear();
});

test.each([false, true])('close restores the previous IME with displaced=%s', async (displaced) => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();
  if (displaced) {
    state.settings.set('default_input_method', 'com.android.inputmethod.latin/.LatinIME');
    state.settings.set('agent_device_ime_helper_rebind_displaced', '1');
  }

  const result = await restoreWith(state);

  expect(result).toMatchObject({ restored: true, reason: 'ok' });
  expect(state.settings.get('default_input_method')).toBe('com.samsung/.Keyboard');
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(false);
  expect(state.settings.has('agent_device_ime_helper_rebind_displaced')).toBe(false);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
});

test('startup restores the user keyboard when the retired helper is active', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  const state = stuckDeviceState();
  state.settings.set('default_input_method', LEGACY_HELPER_SERVICE);

  await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(state) },
    { serial: DEVICE.id },
    async () =>
      await restoreOrphanedAndroidTestImeOnDaemonStartup({
        stateDir: STATE_DIR,
        listSerials: async () => [DEVICE.id],
      }),
  );

  expect(state.settings.get('default_input_method')).toBe('com.samsung/.Keyboard');
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(false);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
});

test('restore retains an invalid helper restore target for recovery', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();
  state.settings.set('agent_device_ime_helper_previous_ime', LEGACY_HELPER_SERVICE);

  const result = await restoreWith(state);

  expect(result).toMatchObject({ restored: false, reason: 'invalid-restore-target' });
  expect(host.diagnostics).toContainEqual({
    phase: 'android_test_ime_restore_target_invalid',
    level: 'warn',
  });
  expect(state.settings.get('default_input_method')).toBe(HELPER_SERVICE);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('a stale helper restore target clears its marker after the user keyboard is active', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();
  state.settings.set('default_input_method', 'com.android.inputmethod.latin/.LatinIME');
  state.settings.set('agent_device_ime_helper_previous_ime', LEGACY_HELPER_SERVICE);

  const result = await restoreWith(state);

  expect(result).toMatchObject({ restored: false, reason: 'helper-not-active' });
  expect(state.settings.get('default_input_method')).toBe(
    'com.android.inputmethod.latin/.LatinIME',
  );
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
});

test('an unreadable rebind record keeps the restore record and the marker for a retry', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  // An unconfirmed rebind left Android on its fallback IME; the close-time record read times out.
  const state = stuckDeviceState();
  state.settings.set('default_input_method', 'com.android.inputmethod.latin/.LatinIME');
  state.settings.set('agent_device_ime_helper_rebind_displaced', '1');
  const deviceAdb = fakeImeDeviceAdb(state);

  const result = await withAndroidAdbProvider(
    {
      exec: async (args) =>
        args[2] === 'get' && args[4] === 'agent_device_ime_helper_rebind_displaced'
          ? { exitCode: 1, stdout: '', stderr: 'timed out' }
          : await deviceAdb(args),
    },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  expect(result).toMatchObject({ restored: false, reason: 'record-unreadable' });
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('a failed restore keeps the record and the marker for a later retry', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();
  state.imeSetFails = true;

  const result = await restoreWith(state);

  expect(result).toMatchObject({ restored: false, reason: 'set-failed' });
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('devices this process never activated are left alone, marker and all', async () => {
  // The retained marker is the only record an orphaned helper has after a daemon restart; a
  // close that inspected nothing must not consume it.
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  const state = stuckDeviceState();
  const result = await restoreWith(state);
  expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
  expect(state.settings.get('default_input_method')).toBe(HELPER_SERVICE);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

// #3318: `ime set` is durable only after SettingsProvider's delayed XML flush (AOSP caps it at
// 2 s), so a kill started while that window is open reboots the emulator onto the helper IME.
test('a restore before an emulator shutdown waits out the settings-provider flush window', async () => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const markerDuringSettle: string[][] = [];
  sleep.mockImplementationOnce(async () => {
    // The marker must survive the settle so a daemon crash mid-window still recovers.
    markerDuringSettle.push([...(host.markerStore.get(STATE_DIR) ?? [])]);
  });
  const signal = new AbortController().signal;

  const result = await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(stuckDeviceState()) },
    { serial: DEVICE.id },
    async () =>
      await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: true, signal }),
  );

  expect(result).toMatchObject({ restored: true, reason: 'ok' });
  expect(sleep).toHaveBeenCalledTimes(1);
  // The window had barely opened at the wait, so the derived remainder is nearly the whole
  // budget; derive both bounds from the constant so a changed window shifts the bound too.
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  // A cancelled close never reaches the kill, so the settle stops early with it (see the
  // abort-mid-settle tests below for what an early stop must preserve).
  expect(sleep.mock.calls[0]?.[1]).toBe(signal);
  expect(markerDuringSettle).toEqual([[DEVICE.id]]);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
});

describe('a close cancelled mid-settle', () => {
  // The real sleep resolves early (never rejects) when its signal aborts; the mock has to behave
  // the same or the abort branch is never exercised.
  function abortAwareSleep(signal?: AbortSignal): Promise<void> {
    return signal?.aborted ? Promise.resolve() : new Promise(() => {});
  }

  test('keeps the flush-settle deadline and the pending marker for the next close', async () => {
    const host = bindAndroidAdbHostStub();
    await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
    setAndroidTestImeActiveForTests(DEVICE, true);
    const controller = new AbortController();
    sleep.mockImplementationOnce((_ms, signal) => {
      controller.abort();
      return abortAwareSleep(signal);
    });

    const result = await withAndroidAdbProvider(
      { exec: fakeImeDeviceAdb(stuckDeviceState()) },
      { serial: DEVICE.id },
      async () =>
        await restoreAndroidTestIme(DEVICE, {
          stateDir: STATE_DIR,
          shutdownTarget: true,
          signal: controller.signal,
        }),
    );

    // The keyboard really was restored, but an aborted settle is not a completed settle: the
    // marker survives so a crash-recovery path still covers the unfinished flush window, and the
    // durable record keeps the remaining wait derivable for the next kill-bound caller.
    expect(result).toMatchObject({ restored: true, reason: 'ok' });
    expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
    expect(flushRecordSerials(host)).toEqual([DEVICE.id]);
  });

  test('a second close waits out the remaining window before it may return to the kill', async () => {
    const host = bindAndroidAdbHostStub();
    await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
    setAndroidTestImeActiveForTests(DEVICE, true);
    const first = new AbortController();
    sleep.mockImplementationOnce((_ms, signal) => {
      first.abort();
      return abortAwareSleep(signal);
    });
    const deviceAdb = fakeImeDeviceAdb(stuckDeviceState());
    await withAndroidAdbProvider(
      { exec: deviceAdb },
      { serial: DEVICE.id },
      async () =>
        await restoreAndroidTestIme(DEVICE, {
          stateDir: STATE_DIR,
          shutdownTarget: true,
          signal: first.signal,
        }),
    );

    // The owned flag is gone, so this close inspects nothing — yet the kill it precedes must
    // still wait for the window the aborted close left open, and consuming that deadline is what
    // earns the marker clear (a nothing-inspected close could never clear it on its own).
    sleep.mockClear();
    const second = new AbortController();
    const result = await withAndroidAdbProvider(
      { exec: deviceAdb },
      { serial: DEVICE.id },
      async () =>
        await restoreAndroidTestIme(DEVICE, {
          stateDir: STATE_DIR,
          shutdownTarget: true,
          signal: second.signal,
        }),
    );

    expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]?.[0]).toBeGreaterThan(0);
    expect(sleep.mock.calls[0]?.[1]).toBe(second.signal);
    expect(flushRecordSerials(host)).toEqual([]);
    expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
  });

  test('a restore while a window is open coalesces into one deadline, not two waits', async () => {
    const host = bindAndroidAdbHostStub();
    setAndroidTestImeActiveForTests(DEVICE, true);
    // A window from an earlier aborted close still has most of its budget left when this close's
    // own restore writes again. SettingsState rewrites the whole file, so one wait to the newer
    // write's window persists both writes — the newer deadline replaces the older one, never a second entry.
    // The seeded elapsed (one twentieth of the window) and the expected sleep band are both
    // derived from the window constant, so a changed window keeps this test's meaning.
    const elapsedBeforeCloseMs = Math.round(SETTINGS_PROVIDER_FLUSH_SETTLE_MS / 20);
    await seedRestoreRecord(host, DEVICE.id, elapsedBeforeCloseMs);

    const result = await withAndroidAdbProvider(
      { exec: fakeImeDeviceAdb(stuckDeviceState()) },
      { serial: DEVICE.id },
      async () =>
        await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: true }),
    );

    expect(result).toMatchObject({ restored: true, reason: 'ok' });
    expect(sleep).toHaveBeenCalledTimes(1);
    // This close's OWN restore re-registers the record at nearly the full window (the earlier
    // record was older), so the sleep is derived from the fresh write, not from the seeded one.
    expect(sleep.mock.calls[0]?.[0]).toBeGreaterThan(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
    expect(flushRecordSerials(host)).toEqual([]);
  });

  test('a second close after the window already elapsed skips the wait', async () => {
    const host = bindAndroidAdbHostStub();
    await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
    // A restore whose whole flush window has already passed (the +1 keeps it elapsed for any
    // constant, instead of the number that happened to be window+1 at writing time).
    await seedRestoreRecord(host, DEVICE.id, SETTINGS_PROVIDER_FLUSH_SETTLE_MS + 1);

    const result = await withAndroidAdbProvider(
      { exec: fakeImeDeviceAdb(stuckDeviceState()) },
      { serial: DEVICE.id },
      async () =>
        await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: true }),
    );

    expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
    expect(sleep).not.toHaveBeenCalled();
    expect(flushRecordSerials(host)).toEqual([]);
    // Load-bearing on this close: it inspected nothing (not-activated-here), and covering the
    // window a confirmed restore had opened is the only thing that earns clearing this marker.
    expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
  });

  test('an ordinary close never waits on a pending window it cannot race', async () => {
    const host = bindAndroidAdbHostStub();
    await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
    await seedRestoreRecord(host, DEVICE.id, 0);

    const result = await withAndroidAdbProvider(
      { exec: fakeImeDeviceAdb(stuckDeviceState()) },
      { serial: DEVICE.id },
      async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
    );

    expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
    expect(sleep).not.toHaveBeenCalled();
    // An ordinary close consumes nothing and inspects nothing: both stay for the next caller.
    expect(flushRecordSerials(host)).toEqual([DEVICE.id]);
    expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
  });
});

test('an ordinary close restores without any flush wait but registers the window', async () => {
  const host = bindAndroidAdbHostStub();
  setAndroidTestImeActiveForTests(DEVICE, true);

  const result = await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(stuckDeviceState()) },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: false }),
  );

  expect(result).toMatchObject({ restored: true, reason: 'ok' });
  expect(sleep).not.toHaveBeenCalled();
  // Registration is what lets a later kill-bound close — including another session's — see the
  // window this restore opened.
  expect(flushRecordSerials(host)).toEqual([DEVICE.id]);
});

test("a kill-bound close after another close's restore waits out the registered window", async () => {
  // The cross-session hole: session A's ordinary close confirmed the restore and
  // dropped ownership; session B's close --shutdown must not kill inside A's flush window even
  // though its own call inspects nothing.
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const deviceAdb = fakeImeDeviceAdb(stuckDeviceState());
  await withAndroidAdbProvider(
    { exec: deviceAdb },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: false }),
  );
  // Call one's own contribution, asserted before call two so the two calls' effects stay
  // separable: a confirmed ordinary restore earns the marker clear on the spot, and its only
  // flush-window residue is the registered record. (That the clear is EARNED — an inspected
  // 'ok' with no wait owed — is what this asserts; the clear-not-earned branches live in the
  // cancelled-mid-settle suite, where the first close leaves the marker in place.)
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
  expect(flushRecordSerials(host)).toEqual([DEVICE.id]);

  sleep.mockClear();
  const result = await withAndroidAdbProvider(
    { exec: deviceAdb },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: true }),
  );

  // Call two's load-bearing contribution: it owns nothing and inspected nothing, yet the kill
  // it precedes waits for the window call one registered, and covering it retires the entry.
  expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThan(0);
  expect(flushRecordSerials(host)).toEqual([]);
});

test('a not-activated shutdown covering an unconfirmed window kills but keeps the marker', async () => {
  // A failed restore still owes the kill-bound hold — the provider may have accepted the
  // write — but its record proves only issuance, not recovery. An uninspected kill-bound close
  // must therefore wait the window out AND leave the durable marker for the startup scan to
  // retry: the helper may still be active and the persisted target intact.
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const failingState = stuckDeviceState();
  failingState.imeSetFails = true;
  const deviceAdb = fakeImeDeviceAdb(failingState);

  await withAndroidAdbProvider(
    { exec: deviceAdb },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: false }),
  );
  // Call one: set-failed retained the marker and registered an unconfirmed window.
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
  expect(host.flushRecordStore.get(flushRecordKey(STATE_DIR, DEVICE.id))?.confirmed).toBe(false);

  sleep.mockClear();
  const result = await withAndroidAdbProvider(
    { exec: deviceAdb },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR, shutdownTarget: true }),
  );

  // Call two: it waited (the hold is owed regardless of provenance) and retired the record, but
  // covering an ISSUED-only window does not earn the clear — the marker survives so startup
  // recovery retries the restore a confirmed close would have completed. Call two starts
  // sub-ms after call one registered, so the derived remainder is nearly the whole window.
  expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  expect(flushRecordSerials(host)).toEqual([]);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('a kill-bound close after a daemon restart waits but trusts no inherited provenance', async () => {
  // #3346: the previous daemon confirmed a restore and exited inside the window. This daemon
  // must still hold the kill, but the dead process's confirmation cannot speak for activations
  // that may have followed it, so covering the window does not earn the marker clear.
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  await seedRestoreRecord(host, DEVICE.id, 0, { writer: 'previous-daemon' });

  const result = await restoreWith(stuckDeviceState(), { shutdownTarget: true });

  expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  expect(flushRecordSerials(host)).toEqual([]);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('a restore records its flush window before it issues the write', async () => {
  // A daemon that dies between `ime set` and the registrar's finally must still leave the
  // next process a window to wait out.
  const host = bindAndroidAdbHostStub();
  setAndroidTestImeActiveForTests(DEVICE, true);
  const deviceAdb = fakeImeDeviceAdb(stuckDeviceState());
  const recordedAtImeSet: string[][] = [];

  await withAndroidAdbProvider(
    {
      exec: async (args, options) => {
        if (args[1] === 'ime' && args[2] === 'set') recordedAtImeSet.push(flushRecordSerials(host));
        return await deviceAdb(args, options);
      },
    },
    { serial: DEVICE.id },
    async () => await restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  expect(recordedAtImeSet).toEqual([[DEVICE.id]]);
});

test('an unwritable state dir still restores the IME and holds this close for the window', async () => {
  const host = bindAndroidAdbHostStub({
    imeFlushRecords: {
      write: async () => {
        throw new Error('EACCES: permission denied');
      },
      clear: async () => {},
      read: async () => undefined,
    },
  });
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();

  const result = await restoreWith(state, { shutdownTarget: true });

  expect(result).toMatchObject({ restored: true, reason: 'ok' });
  expect(state.settings.get('default_input_method')).toBe('com.samsung/.Keyboard');
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  expect(host.diagnostics).toContainEqual({
    phase: 'android_test_ime_flush_record_write_failed',
    level: 'warn',
  });
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
});

test('an unrecordable window from an ordinary close still holds a later standalone shutdown', async () => {
  // A regular file at the flush-record path fails every record write while `ime set` and its
  // read-back succeed. The ordinary close stays wait-free and clears its marker, so only this
  // daemon's fallback deadline can keep the standalone shutdown out of the window.
  bindAndroidAdbHostStub({
    imeFlushRecords: {
      write: async () => {
        throw Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' });
      },
      clear: async () => {},
      read: async () => undefined,
    },
  });
  setAndroidTestImeActiveForTests(DEVICE, true);
  const run = vi.fn(async ({ args }: { args: readonly string[] }) => {
    if (args.at(-1) === 'get-state') {
      return { stdout: '', stderr: 'adb: no devices/emulators found', exitCode: 1 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  let releaseSleep!: () => void;
  const settled = new Promise<void>((resolve) => {
    releaseSleep = resolve;
  });

  await expect(restoreWith(stuckDeviceState())).resolves.toMatchObject({ reason: 'ok' });
  expect(sleep).not.toHaveBeenCalled();

  sleep.mockImplementationOnce(() => settled);
  const kill = createAndroidShutdownRuntime({
    commands: { which: async () => 'adb', run },
    stateDir: STATE_DIR,
  }).shutdownTarget(DEVICE, new AbortController().signal);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  expect(run).not.toHaveBeenCalled();
  releaseSleep();
  await expect(kill).resolves.toMatchObject({ success: true });
  expect(run.mock.calls.map(([request]) => request.args)).toEqual([
    ['-s', DEVICE.id, 'emu', 'kill'],
    ['-s', DEVICE.id, 'get-state'],
  ]);
});

test('an unrecorded newer write outranks an older confirmed record for the marker clear', async () => {
  // The record holds an older confirmed window; the newest write failed to record, so only its
  // fallback deadline remains. Covering both must report the newest write's unconfirmed
  // provenance, and the uninspected close must keep the marker for the startup retry.
  const records = new Map<string, AndroidTestImeFlushRecord>();
  let failWrites = false;
  const host = bindAndroidAdbHostStub({
    imeFlushRecords: {
      write: async (stateDir, serial, record) => {
        if (failWrites) throw new Error('ENOSPC: no space left on device');
        records.set(flushRecordKey(stateDir, serial), record);
      },
      clear: async (stateDir, serial) => {
        records.delete(flushRecordKey(stateDir, serial));
      },
      read: async (stateDir, serial) => records.get(flushRecordKey(stateDir, serial)),
    },
  });
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  await registerTestImeRestore(STATE_DIR, DEVICE.id, true);
  const key = flushRecordKey(STATE_DIR, DEVICE.id);
  const confirmedRecord = records.get(key);
  if (!confirmedRecord) throw new Error('confirmed record missing');
  records.set(key, { ...confirmedRecord, deadlineMs: confirmedRecord.deadlineMs - 100 });
  failWrites = true;
  await registerTestImeRestore(STATE_DIR, DEVICE.id, true);

  const result = await restoreWith(stuckDeviceState(), { shutdownTarget: true });

  expect(result).toEqual({ restored: false, reason: 'not-activated-here' });
  expect(sleep).toHaveBeenCalledTimes(2);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test('a shutdown of a physical device restores without any flush wait', async () => {
  bindAndroidAdbHostStub();
  const device: DeviceInfo = { ...DEVICE, kind: 'device', id: 'R5800ABC1' };
  setAndroidTestImeActiveForTests(device, true);

  const result = await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(stuckDeviceState()) },
    { serial: device.id },
    async () => await restoreAndroidTestIme(device, { stateDir: STATE_DIR, shutdownTarget: true }),
  );

  expect(result).toMatchObject({ restored: true, reason: 'ok' });
  expect(sleep).not.toHaveBeenCalled();
});

test('a restore that did not switch the IME back still owes the flush wait it may have written', async () => {
  // A readback mismatch cannot prove the provider never accepted the write, so the issued
  // write owes the kill-bound hold like any other — while the retained record and marker
  // still cover the retry. The hold and the retained evidence are pinned together because
  // this path is exactly where both mechanisms must agree.
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true);
  const state = stuckDeviceState();
  state.imeSetFails = true;

  const result = await restoreWith(state, { shutdownTarget: true });

  expect(result).toMatchObject({ restored: false, reason: 'set-failed' });
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(SETTINGS_PROVIDER_FLUSH_SETTLE_MS * 0.8);
  expect(flushRecordSerials(host)).toEqual([]);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(true);
});

test('startup recovery never scans devices without a pending marker, and retains offline markers', async () => {
  const host = bindAndroidAdbHostStub();
  let listed = 0;
  const listSerials = async () => {
    listed += 1;
    return [];
  };

  await restoreOrphanedAndroidTestImeOnDaemonStartup({ stateDir: STATE_DIR, listSerials });
  expect(listed).toBe(0);

  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  await restoreOrphanedAndroidTestImeOnDaemonStartup({ stateDir: STATE_DIR, listSerials });
  // Offline device: the marker survives for the next reconnect.
  expect(listed).toBe(1);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
});

test.each([false, true])('startup recovers a stuck orphan with displaced=%s', async (displaced) => {
  const host = bindAndroidAdbHostStub();
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  const state = stuckDeviceState();
  if (displaced) {
    state.settings.set('default_input_method', 'com.android.inputmethod.latin/.LatinIME');
    state.settings.set('agent_device_ime_helper_rebind_displaced', '1');
  }

  await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(state) },
    { serial: DEVICE.id },
    async () =>
      await restoreOrphanedAndroidTestImeOnDaemonStartup({
        stateDir: STATE_DIR,
        listSerials: async () => [DEVICE.id],
      }),
  );

  expect(state.settings.get('default_input_method')).toBe('com.samsung/.Keyboard');
  expect(state.settings.has('agent_device_ime_helper_rebind_displaced')).toBe(false);
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(false);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
  // The startup path writes `ime set` like any other restore, so it owes the same flush window:
  // a later kill-bound path (close --shutdown or the shutdown runtime) must not land inside it.
  // Registration is synchronous — daemon boot never pays a sleep for the window.
  expect(flushRecordSerials(host)).toEqual([DEVICE.id]);
  expect(sleep).not.toHaveBeenCalled();
  expect(host.diagnostics).toContainEqual({
    phase: 'android_test_ime_orphan_restored',
    level: 'warn',
  });
});
