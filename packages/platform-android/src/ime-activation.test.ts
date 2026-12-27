import { beforeEach, expect, test } from 'vitest';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidImeHelperArtifact } from './helper-artifacts.ts';
import type { AndroidAdbExecutor } from './adb-transport.ts';
import { bindAndroidAdbHostStub, type AndroidAdbHostStub } from './adb-host.fixtures.ts';
import { withAndroidAdbProvider } from './adb-provider-scope.ts';
import { makeEnsureAndroidHelperInstalled } from './helper-package-install.ts';
import { createAndroidFileHost } from './__tests__/test-utils/android-file-host.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  trustedInstalledSnapshotHelperResult,
} from './__tests__/test-utils/android-snapshot-helper.ts';
import { imeBroadcastAck } from './__tests__/text-input-test-ime.fixtures.ts';
import { typeAndroid } from './text-input.ts';
import {
  restoreAndroidTestIme,
  restoreOrphanedAndroidTestImeOnDaemonStartup,
} from './ime-restore.ts';
import { activateAndroidTestIme } from './ime-activation.ts';
import { fakeImeDeviceAdb, type FakeImeDeviceState } from './ime-device.fixtures.ts';
import {
  getAndroidTestImeOwnership,
  isAndroidTestImeActive,
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
} from './ime-state.ts';
import { resetAndroidImeHelperInstallCache } from './ime-helper.ts';

const DEVICE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};
const HELPER_SERVICE = 'com.callstack.agentdevice.imehelper/.TestInputMethodService';
const STATE_DIR = '/state';
const activate = () => activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR });
const close = () => restoreAndroidTestIme(DEVICE, { stateDir: STATE_DIR });

const ARTIFACT: AndroidImeHelperArtifact = {
  apkPath: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.apkPath,
  manifest: {
    name: 'android-ime-helper',
    version: '0.0.0',
    assetName: 'helper.apk',
    sha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
    packageName: 'com.callstack.agentdevice.imehelper',
    versionCode: 1,
    serviceComponent: HELPER_SERVICE,
    broadcastProtocol: 'android-ime-helper-v2',
  },
};

function activationHost(): AndroidAdbHostStub {
  return bindAndroidAdbHostStub({
    ensureHelperInstalled: async (_config, request) => ({
      packageName: request.artifact.manifest.packageName,
      versionCode: request.artifact.manifest.versionCode,
      installed: false,
      reason: 'current',
    }),
  });
}

async function activateWith(state: FakeImeDeviceState) {
  return await withAndroidAdbProvider(
    { exec: fakeImeDeviceAdb(state), imeHelperArtifact: ARTIFACT },
    { serial: DEVICE.id },
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );
}

beforeEach(() => {
  resetAndroidTestImeActivationCacheForTests();
  resetAndroidImeHelperInstallCache();
});

test('activation records the restore target and marker, then switches and claims ownership', async () => {
  const host = activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([
      ['default_input_method', 'com.samsung/.Keyboard'],
      ['agent_device_ime_helper_previous_ime', 'com.example.previous/.Keyboard'],
    ]),
  };

  const result = await activateWith(state);

  expect(result).toMatchObject({ outcome: 'settled', activated: true, alreadyActive: false });
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect(state.settings.get('default_input_method')).toBe(HELPER_SERVICE);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([DEVICE.id]);
  expect(isAndroidTestImeActive(DEVICE)).toBe(true);
});

test('activation leaves an unreadable current keyboard and its recovery record alone', async () => {
  const host = activationHost();
  const state = {
    settings: new Map([
      ['default_input_method', HELPER_SERVICE],
      ['agent_device_ime_helper_previous_ime', 'com.samsung/.Keyboard'],
    ]),
    inputMethodReadFails: true,
  };
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);

  const adb = fakeImeDeviceAdb(state);
  const writes: string[] = [];
  const result = await withDeviceAdb(
    async (args) => {
      if (args[2] !== 'get') writes.push(args.join(' '));
      return await adb(args);
    },
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );
  expect(result).toMatchObject({
    outcome: 'settled',
    activated: false,
    alreadyActive: false,
    persistFailed: true,
  });
  expect(isAndroidTestImeActive(DEVICE)).toBe(false);
  expect(writes).toEqual([]);
  expect(host.diagnostics).toEqual([
    { phase: 'android_test_ime_selection_unreadable', level: 'warn' },
  ]);
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect(host.markerStore.get(STATE_DIR)?.has(DEVICE.id)).toBe(true);
});

test('an unreadable switch confirmation preserves the restore target and marker', async () => {
  const host = activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
  };
  const adb = fakeImeDeviceAdb(state);
  const exec: AndroidAdbExecutor = async (args) => {
    const result = await adb(args);
    if (args[1] === 'ime' && args[2] === 'set') state.inputMethodReadFails = true;
    return result;
  };

  const result = await withDeviceAdb(
    exec,
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  expect(result).toMatchObject({ activated: false, alreadyActive: false });
  expect(isAndroidTestImeActive(DEVICE)).toBe(false);
  expect(state.settings.get('default_input_method')).toBe(HELPER_SERVICE);
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect(host.markerStore.get(STATE_DIR)?.has(DEVICE.id)).toBe(true);
});

test.each([
  {
    failure: new AppError('COMMAND_FAILED', 'adb timed out', { timeoutMs: 1, hint: 'retry' }),
    details: {
      reason: 'android_test_ime_activation_failed',
      phase: 'test-ime-activation',
      hint: 'retry',
      adbFailure: 'timeout',
    },
  },
  { failure: createRequestCanceledError(), details: createRequestCanceledError().details },
])('a switch that throws $failure.message keeps the recovery records', async (row) => {
  const host = activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
  };
  const adb = fakeImeDeviceAdb(state);
  const failure = await withDeviceAdb(async (args) => {
    if (args[1] === 'ime' && args[2] === 'set') throw row.failure;
    return await adb(args);
  }, activate).catch((error: unknown) => error);

  expect(failure).toBe(row.failure);
  expect(failure).toMatchObject({ code: row.failure.code, details: row.details });
  expect(row.failure.details?.phase).toBe(row.details?.phase);
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect(host.markerStore.get(STATE_DIR)?.has(DEVICE.id)).toBe(true);
  expect(isAndroidTestImeActive(DEVICE)).toBe(false);
});

test('a switch that never takes effect rolls back records and claims nothing', async () => {
  const host = activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
    imeSetFails: true,
  };

  const result = await activateWith(state);

  expect(result).toMatchObject({ outcome: 'settled', activated: false });
  // Restore record rolled back, marker cleared, no ownership claimed.
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(false);
  expect([...(host.markerStore.get(STATE_DIR) ?? [])]).toEqual([]);
  expect(isAndroidTestImeActive(DEVICE)).toBe(false);
  expect(host.diagnostics).toContainEqual({
    phase: 'android_test_ime_activate_failed',
    level: 'warn',
  });
});

test('an unobtainable helper carries its curated advice into the outcome', async () => {
  bindAndroidAdbHostStub({
    ensureHelperInstalled: async () => {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 30000ms', {
        timeoutMs: 30_000,
        hint: 'check the device screen for a pending install confirmation',
      });
    },
  });
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
  };

  const result = await activateWith(state);

  // The caller logs `reason` plus `hint`; dropping the hint would hide the install-confirmation
  // advice that the helper install seam attached.
  expect(result).toMatchObject({
    outcome: 'helper-unavailable',
    reason: 'adb timed out after 30000ms',
    hint: 'check the device screen for a pending install confirmation',
  });
});

test('an unobtainable helper is an outcome that mutates nothing', async () => {
  const host = bindAndroidAdbHostStub({
    ensureHelperInstalled: async () => {
      throw new Error('device refused the install');
    },
  });
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
  };

  const result = await activateWith(state);

  expect(result).toMatchObject({
    outcome: 'helper-unavailable',
    reason: expect.stringContaining('device refused the install'),
  });
  // No curated advice, no `hint`: the caller's log must not gain per-code boilerplate.
  expect(result).not.toHaveProperty('hint');
  expect(state.settings.has('agent_device_ime_helper_previous_ime')).toBe(false);
  expect(host.markerStore.get(STATE_DIR)).toBeUndefined();
});

async function withDeviceAdb<T>(exec: AndroidAdbExecutor, task: () => Promise<T>): Promise<T> {
  return await withAndroidAdbProvider(
    { exec, imeHelperArtifact: ARTIFACT },
    { serial: DEVICE.id },
    task,
  );
}

const REBIND_DISPLACED = 'agent_device_ime_helper_rebind_displaced';

test('activation does not switch while the rebind record cannot be read', async () => {
  activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([
      ['default_input_method', 'com.android.inputmethod.latin/.LatinIME'],
      ['agent_device_ime_helper_previous_ime', 'com.samsung/.Keyboard'],
      [REBIND_DISPLACED, '1'],
    ]),
  };
  const deviceAdb = fakeImeDeviceAdb(state);

  const result = await withDeviceAdb(
    async (args) =>
      args[1] === 'settings' && args[2] === 'get' && args[4] === REBIND_DISPLACED
        ? { exitCode: 1, stdout: '', stderr: 'timed out' }
        : await deviceAdb(args),
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  expect(result).toMatchObject({ activated: false, persistFailed: true });
  expect(state.settings.get('agent_device_ime_helper_previous_ime')).toBe('com.samsung/.Keyboard');
  expect(state.settings.get('default_input_method')).toBe(
    'com.android.inputmethod.latin/.LatinIME',
  );
  expect(isAndroidTestImeActive(DEVICE)).toBe(false);
});

test('an idempotent activation keeps a rebind the device record marks as unconfirmed', async () => {
  activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([['default_input_method', 'com.samsung/.Keyboard']]),
  };
  await activateWith(state);
  state.settings.set(REBIND_DISPLACED, '1');
  resetAndroidTestImeActivationCacheForTests();

  const result = await activateWith(state);

  expect(result).toMatchObject({ alreadyActive: true });
  expect(getAndroidTestImeOwnership(DEVICE)?.rebindUnconfirmed).toBe(true);
});

test('a displaced rebind retains its target when the selected keyboard is unreadable', async () => {
  activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([
      ['default_input_method', 'com.android.inputmethod.latin/.LatinIME'],
      ['agent_device_ime_helper_previous_ime', 'com.samsung/.Keyboard'],
      [REBIND_DISPLACED, '1'],
    ]),
    inputMethodReadFails: true,
  };
  const adb = fakeImeDeviceAdb(state);
  const result = await withDeviceAdb(
    async (args) => {
      if (args[1] === 'ime' && args[2] === 'set') state.inputMethodReadFails = false;
      return await adb(args);
    },
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  expect(result).toMatchObject({ activated: true, previousIme: 'com.samsung/.Keyboard' });
  expect(state.settings.has(REBIND_DISPLACED)).toBe(false);
});

test('a confirmed activation clears a rebind record left without a restore record', async () => {
  activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([
      ['default_input_method', 'com.samsung/.Keyboard'],
      [REBIND_DISPLACED, '1'],
    ]),
  };

  const result = await activateWith(state);

  expect(result).toMatchObject({ activated: true, previousIme: 'com.samsung/.Keyboard' });
  expect(state.settings.has(REBIND_DISPLACED)).toBe(false);
  expect(getAndroidTestImeOwnership(DEVICE)?.rebindUnconfirmed).toBe(false);
});

test('activation claims ownership before settling an earlier rebind record', async () => {
  activationHost();
  const state: FakeImeDeviceState = {
    settings: new Map([
      ['default_input_method', 'com.android.inputmethod.latin/.LatinIME'],
      ['agent_device_ime_helper_previous_ime', 'com.samsung/.Keyboard'],
      [REBIND_DISPLACED, '1'],
    ]),
  };
  const deviceAdb = fakeImeDeviceAdb(state);

  const activation = withDeviceAdb(
    async (args) => {
      if (args[2] === 'delete' && args[4] === REBIND_DISPLACED) throw new Error('adb timed out');
      return await deviceAdb(args);
    },
    async () => await activateAndroidTestIme(DEVICE, { stateDir: STATE_DIR }),
  );

  await expect(activation).rejects.toThrow('adb timed out');
  expect(state.settings.get('default_input_method')).toBe(HELPER_SERVICE);
  expect(getAndroidTestImeOwnership(DEVICE)?.rebindUnconfirmed).toBe(true);
});

test.each([
  ['readable', 'readable'],
  ['unreadable', 'readable'],
  ['rejected', 'readable'],
  ['readable', 'unreadable'],
])(
  'activation reads the default IME around replacement (%s before, %s after) and once when current',
  async (preInstallRead, postInstallRead) => {
    bindAndroidAdbHostStub({
      files: createAndroidFileHost(),
      ensureHelperInstalled: (config, request) => makeEnsureAndroidHelperInstalled(config)(request),
    });
    const fallback = 'com.android.inputmethod.latin/.LatinIME';
    const userIme = 'com.samsung/.Keyboard';
    const state: FakeImeDeviceState = {
      settings: new Map([
        ['default_input_method', HELPER_SERVICE],
        ['agent_device_ime_helper_previous_ime', userIme],
      ]),
    };
    const deviceAdb = fakeImeDeviceAdb(state);
    const operations: string[] = [];
    let installed = false;
    let nextSelectionRead = preInstallRead;
    const readError = new AppError('COMMAND_FAILED', 'settings transport failed');
    const exec: AndroidAdbExecutor = async (args) => {
      if (args.join(' ').includes('dumpsys package')) operations.push('version');
      if (!installed && args.join(' ').includes('dumpsys package')) {
        return { exitCode: 1, stdout: '', stderr: 'Unable to find package' };
      }
      const installedHelper = installed
        ? trustedInstalledSnapshotHelperResult(args, ARTIFACT)
        : undefined;
      if (installedHelper) return installedHelper;
      if (args[1] === 'ime' && args[2] === 'list') {
        return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
      }
      if (args[2] === 'put' && args[4] === REBIND_DISPLACED) operations.push('mark');
      if (args[4] === 'default_input_method') {
        operations.push(`read ${state.settings.get('default_input_method')}`);
        if (nextSelectionRead === 'rejected') throw readError;
        if (nextSelectionRead === 'unreadable') {
          nextSelectionRead = 'readable';
          return { exitCode: 1, stdout: '', stderr: 'adb error' };
        }
      }
      return await deviceAdb(args);
    };
    const install = async () => {
      operations.push('install');
      installed = true;
      nextSelectionRead = postInstallRead;
      state.settings.set('default_input_method', fallback);
      return { exitCode: 0, stdout: 'Success', stderr: '' };
    };
    await withAndroidAdbProvider(
      { exec, install, imeHelperArtifact: ARTIFACT },
      { serial: DEVICE.id },
      async () => {
        if (preInstallRead === 'rejected') {
          await expect(activate()).rejects.toBe(readError);
          expect(operations).toEqual(['version', `read ${HELPER_SERVICE}`]);
          return;
        }
        expect(await activate()).toMatchObject({ activated: true, previousIme: userIme });
        expect
          .soft(operations)
          .toEqual([
            'version',
            `read ${HELPER_SERVICE}`,
            'install',
            `read ${fallback}`,
            `read ${HELPER_SERVICE}`,
          ]);
        for (const cached of [true, false]) {
          if (!cached) resetAndroidImeHelperInstallCache();
          operations.length = 0;
          expect(await activate()).toMatchObject({ alreadyActive: true, previousIme: userIme });
          expect.soft(operations).toEqual(['version', `read ${HELPER_SERVICE}`]);
        }
      },
    );
  },
);

const USER_IME = 'com.samsung/.Keyboard';
const LATER_IME = 'com.example/.Keyboard';

async function replacement(
  route: 'newer' | 'signature' | 'in-place',
  failure: 'mark' | 'install' | 'read',
) {
  const host = bindAndroidAdbHostStub({
    files: createAndroidFileHost(),
    ensureHelperInstalled: (config, request) => makeEnsureAndroidHelperInstalled(config)(request),
  });
  await host.imeRecoveryMarkers.write(STATE_DIR, DEVICE.id);
  setAndroidTestImeActiveForTests(DEVICE, true, STATE_DIR);
  const settings = new Map([
    ['default_input_method', HELPER_SERVICE],
    ['agent_device_ime_helper_previous_ime', USER_IME],
  ]);
  const adb = fakeImeDeviceAdb({ settings, settingsWritesFail: failure === 'mark' });
  const calls: string[] = [];
  let installed = false;
  const timeout = new AppError('COMMAND_FAILED', 'adb timed out', { timeoutMs: 5000 });
  const exec: AndroidAdbExecutor = async (args) => {
    if (args.join(' ').includes('dumpsys package')) {
      const version = route === 'newer' ? 2 : 0;
      const stdout = `Package [${ARTIFACT.manifest.packageName}]\n versionCode=${version}`;
      return { exitCode: 0, stdout, stderr: '' };
    }
    if (args[0] === 'uninstall') {
      calls.push('uninstall');
      settings.set('default_input_method', 'com.android.inputmethod.latin/.LatinIME');
      return { exitCode: 0, stdout: 'Success', stderr: '' };
    }
    if (args[2] === 'list') return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
    if (args[4] === REBIND_DISPLACED) calls.push(args[2] ?? '');
    if (installed && args[4] === 'default_input_method') throw timeout;
    return await adb(args);
  };
  const install = async () => {
    if (route === 'signature' && !calls.includes('uninstall')) {
      return { exitCode: 1, stdout: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', stderr: '' };
    }
    if (failure === 'install') throw timeout;
    installed = true;
    return { exitCode: 0, stdout: 'Success', stderr: '' };
  };
  const attempt = withAndroidAdbProvider(
    { exec, install, imeHelperArtifact: ARTIFACT },
    { serial: DEVICE.id },
    activate,
  );
  if (failure === 'read') await expect(attempt).rejects.toBe(timeout);
  else expect(await attempt).toMatchObject({ outcome: 'helper-unavailable' });
  return { settings, calls, adb };
}

test('reopen after an interrupted downgrade keeps the keyboard saved before removal', async () => {
  const { settings, calls, adb } = await replacement('newer', 'read');
  expect(calls).toEqual(['put', 'get', 'uninstall']);
  resetAndroidTestImeActivationCacheForTests();
  activationHost();
  await withDeviceAdb(adb, async () => {
    expect(await activate()).toMatchObject({ previousIme: USER_IME });
    await close();
  });
  expect(settings.get('default_input_method')).toBe(USER_IME);
  expect(settings.has(REBIND_DISPLACED)).toBe(false);
});

test('close restores the keyboard after a failed signature replacement', async () => {
  const { settings, calls, adb } = await replacement('signature', 'install');
  expect(calls).toEqual(['put', 'get', 'uninstall']);
  await withDeviceAdb(adb, close);
  expect(settings.get('default_input_method')).toBe(USER_IME);
});

test('a refused displacement write prevents uninstall', async () => {
  const { calls } = await replacement('newer', 'mark');
  expect(calls).toEqual(['put']);
  expect(getAndroidTestImeOwnership(DEVICE)?.rebindUnconfirmed).toBe(false);
});

test('an existing owner rebinds before sending text after an interrupted install', async () => {
  const { adb, settings } = await replacement('newer', 'read');
  const calls: string[] = [];
  await withDeviceAdb(
    async (args) => {
      if (args[1] === 'ime' || args[1] === 'am') calls.push(args[2] ?? '');
      if (args[1] === 'am') return imeBroadcastAck(args, { currentText: '' });
      return await adb(args);
    },
    async () => await typeAndroid(DEVICE, 'Jane'),
  );
  expect(calls).toEqual(['disable', 'enable', 'set', 'broadcast']);
  expect(settings.has(REBIND_DISPLACED)).toBe(false);
});

test.each(['close', 'reopen', 'startup'])(
  '%s preserves a later keyboard choice after an in-place timeout',
  async (recovery) => {
    const { settings, calls, adb } = await replacement('in-place', 'install');
    expect(calls).toEqual([]);
    settings.set('default_input_method', LATER_IME);
    await withDeviceAdb(adb, async () => {
      if (recovery === 'startup') {
        resetAndroidTestImeActivationCacheForTests();
        await restoreOrphanedAndroidTestImeOnDaemonStartup({
          stateDir: STATE_DIR,
          listSerials: async () => [DEVICE.id],
        });
      } else {
        if (recovery === 'reopen') {
          activationHost();
          expect(await activate()).toMatchObject({ previousIme: LATER_IME });
        }
        await close();
      }
    });
    expect(settings.get('default_input_method')).toBe(LATER_IME);
  },
);
