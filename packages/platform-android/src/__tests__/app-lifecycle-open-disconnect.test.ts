import { test } from 'vitest';
import assert from 'node:assert/strict';
import { openAndroidApp } from '../app-lifecycle.ts';
import { AppError } from '@agent-device/kernel/errors';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { withFakeAdb } from './test-utils/fake-adb.ts';

function assertMissingDevice(error: unknown, serial: string): true {
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'DEVICE_NOT_FOUND');
  assert.equal(error.details?.serial, serial);
  assert.equal(error.details?.adbFailure, 'device_not_found');
  assert.equal(error.details?.adbHostRefusal, true);
  assert.match(String(error.details?.hint), /adb devices/);
  return true;
}

test.each([
  ['package', 1],
  ['activity', 1],
  ['resolution', 2],
  ['fallback', 3],
  ['package check', 3],
] as const)('openAndroidApp stops at a missing serial during %s', async (stage, count) => {
  const serial = '192.0.2.1:5555';
  await withFakeAdb(
    (args) => {
      if (args.includes('-p') && count > 1) return { exitCode: 1 };
      if (args.includes('resolve-activity') && stage === 'fallback') return 'com.example.app/.Main';
      if (args.includes('resolve-activity') && stage === 'package check')
        return 'No activity found';
      return { exitCode: 1, stderr: `adb: device '${serial}' not found\n` };
    },
    async ({ calls, device }) => {
      const activity = stage === 'activity' ? '.Main' : undefined;
      await assert.rejects(openAndroidApp(device, 'com.example.app', activity), (error) =>
        assertMissingDevice(error, serial),
      );
      assert.equal(calls.length, count);
    },
    { device: { ...ANDROID_EMULATOR, kind: 'device', target: 'mobile', id: serial } },
  );
});

test.each([
  ['Clock', 'pm list packages', false],
  ['Clock', 'pm list packages', true],
  ['com.example.app', 'pidof com.example.app', false],
  ['com.example.app', 'am force-stop com.example.app', false],
  ['com.example.app', 'am force-stop com.example.app', true],
] as const)(
  'openAndroidApp reports a missing device during %s setup at %s (returned failure: %s)',
  async (app, probe, returnFailedResults) => {
    const serial = '127.0.0.1:5556';
    await withFakeAdb(
      (args) => {
        if (args.slice(1).join(' ') === probe) {
          return { exitCode: 1, stderr: `adb: device '${serial}' not found\n` };
        }
        if (args.includes('pidof')) return { exitCode: 1 };
        throw new Error(`Unexpected command after missing device: ${args.join(' ')}`);
      },
      async ({ calls, device }) => {
        await assert.rejects(
          openAndroidApp(device, app, { terminateRunningApp: app !== 'Clock' }),
          (error) => assertMissingDevice(error, serial),
        );
        assert.equal(calls.at(-1)?.slice(1).join(' '), probe);
      },
      { device: { ...ANDROID_EMULATOR, id: serial }, returnFailedResults },
    );
  },
);

test('openAndroidApp keeps a no-devices refusal when the transport redacts stderr', async () => {
  await withFakeAdb(
    () => ({
      exitCode: 1,
      failure: { reason: 'no_devices', hostRefusal: true, hint: 'Check the device connection.' },
    }),
    async ({ device, calls }) => {
      await assert.rejects(openAndroidApp(device, 'com.example.app'), (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'DEVICE_NOT_FOUND');
        assert.equal(error.details?.adbFailure, 'no_devices');
        assert.equal(error.details?.adbHostRefusal, true);
        assert.equal(error.details?.hint, 'Check the device connection.');
        return true;
      });
      assert.equal(calls.length, 1);
    },
  );
});

test('openAndroidApp still resolves a component when the device itself reports an error', async () => {
  await withFakeAdb(
    (args) => {
      if (args.includes('-p')) {
        return { exitCode: 1, stdout: 'Starting: Intent', stderr: 'error: device not found' };
      }
      if (args.includes('resolve-activity')) return 'com.example.app/.Main';
      return 'Status: ok\nActivity: com.example.app/.Main';
    },
    async ({ device }) => {
      assert.equal(await openAndroidApp(device, 'com.example.app'), 'com.example.app');
    },
  );
});
