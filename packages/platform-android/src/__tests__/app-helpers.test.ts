import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import type { AndroidAdbExecutor } from '../adb-executor.ts';
import { createDeviceAdbExecutor } from '../adb-executor.ts';
import { listAndroidAppsWithAdb } from '../app-helpers.ts';
import { mkdtempForTest } from './test-utils/tmp-dir.ts';

async function withMockedAdbScript(script: string, run: () => Promise<void>): Promise<void> {
  const tmpDir = await mkdtempForTest('agent-device-android-app-helpers-');
  const adbPath = path.join(tmpDir, 'adb');
  await fs.writeFile(adbPath, script, 'utf8');
  await fs.chmod(adbPath, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${tmpDir}${path.delimiter}${previousPath ?? ''}`;
  try {
    await run();
  } finally {
    process.env.PATH = previousPath;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('listAndroidAppsWithAdb queries both launcher categories for a TV target', async () => {
  // Fire OS apps register under either launcher category, so a TV listing merges both queries.
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    if (args.includes('query-activities')) {
      return {
        exitCode: 0,
        stdout: args.includes('android.intent.category.LAUNCHER')
          ? 'com.example.fireosapp/.MainActivity\n'
          : '',
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const apps = await listAndroidAppsWithAdb(adb, { filter: 'all', target: 'tv' });

  assert.deepEqual(apps, [{ package: 'com.example.fireosapp', name: 'Fireosapp' }]);
  assert.deepEqual(calls.map((call) => call.at(-1)).sort(), [
    'android.intent.category.LAUNCHER',
    'android.intent.category.LEANBACK_LAUNCHER',
  ]);
});

test('listAndroidAppsWithAdb uses an injected executor', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    if (args.includes('query-activities')) {
      return {
        exitCode: 0,
        stdout: 'com.example.alpha/.MainActivity\ncom.example.beta/.MainActivity\n',
        stderr: '',
      };
    }
    return {
      exitCode: 0,
      stdout: 'package:com.example.beta\n',
      stderr: '',
    };
  };

  const apps = await listAndroidAppsWithAdb(adb, { filter: 'user-installed', target: 'mobile' });

  assert.deepEqual(apps, [{ package: 'com.example.beta', name: 'Beta' }]);
  assert.deepEqual(calls, [
    [
      'shell',
      'cmd',
      'package',
      'query-activities',
      '--brief',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
    ],
    ['shell', 'pm', 'list', 'packages', '-3'],
  ]);
});

test.each(['mobile', 'tv'] as const)(
  'default %s inventory starts the user read while launcher queries are pending',
  async (target) => {
    const launcher = Promise.withResolvers<void>();
    const calls: string[] = [];
    const apps = listAndroidAppsWithAdb(
      async (args) => {
        const user = args.includes('pm');
        calls.push(user ? 'user' : 'launcher');
        if (!user) await launcher.promise;
        return {
          exitCode: 0,
          stdout: user ? 'package:com.example.beta' : 'com.example.beta/.MainActivity',
          stderr: '',
        };
      },
      { target },
    );

    const started = [...calls];
    launcher.resolve();
    assert.deepEqual(await apps, [{ package: 'com.example.beta', name: 'Beta' }]);
    assert.deepEqual(
      started,
      target === 'tv' ? ['launcher', 'launcher', 'user'] : ['launcher', 'user'],
    );
  },
);

test.each(['launcher', 'user'])('waits for both reads when %s fails first', async (first) => {
  const second = Promise.withResolvers<void>();
  const launcherError = new Error('launcher');
  const userError = new Error('user');
  const adb: AndroidAdbExecutor = async (args) => {
    const read = args.includes('pm') ? 'user' : 'launcher';
    if (read !== first) await second.promise;
    throw read === 'launcher' ? launcherError : userError;
  };

  let settled = false;
  const result = listAndroidAppsWithAdb(adb, { target: 'mobile' }).catch((error) => {
    settled = true;
    return error;
  });
  await setImmediate();
  const early = settled;
  second.resolve();
  assert.equal(await result, launcherError);
  assert.equal(early, false);
});

test('reports the user package failure when launcher queries succeed', async () => {
  const adb: AndroidAdbExecutor = async (args) =>
    args.includes('pm')
      ? { exitCode: 1, stdout: '', stderr: 'error: device offline' }
      : { exitCode: 0, stdout: '', stderr: '' };

  await expect(listAndroidAppsWithAdb(adb, { target: 'mobile' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { adbFailure: 'device_offline' },
  });
});

test('Android app helpers work with a local ADB provider', async () => {
  await withMockedAdbScript(
    [
      '#!/bin/sh',
      'if [ "$1" = "-s" ]; then',
      '  shift',
      '  shift',
      'fi',
      'if [ "$1" = "shell" ] && [ "$3" = "window" ]; then',
      '  echo "mCurrentFocus=Window{42 u0 com.example.app/.MainActivity}"',
      '  exit 0',
      'fi',
      'if [ "$1" = "shell" ] && [ "$3" = "package" ]; then',
      '  echo "com.example.app/.MainActivity"',
      '  exit 0',
      'fi',
      'if [ "$1" = "shell" ] && [ "$2" = "pm" ] && [ "$3" = "list" ] && [ "$4" = "packages" ] && [ "$5" = "-3" ]; then',
      '  echo "package:com.example.app"',
      '  exit 0',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    async () => {
      const adb = createDeviceAdbExecutor({
        platform: 'android',
        id: 'emulator-5554',
        name: 'Pixel',
        kind: 'emulator',
        booted: true,
      });

      const apps = await listAndroidAppsWithAdb(adb, { target: 'mobile' });

      assert.deepEqual(apps, [{ package: 'com.example.app', name: 'Example' }]);
    },
  );
});

test.each([
  ['missing', "adb: device 'emulator-5554' not found", 'device_not_found'],
  ['offline', 'error: device offline', 'device_offline'],
  ['unauthorized', 'error: device unauthorized.', 'device_unauthorized'],
  ['dropped', 'error: protocol fault: connection reset by peer', 'connection_dropped'],
])(
  'listAndroidAppsWithAdb reports a %s device instead of an empty list',
  async (_label, stderr, adbFailure) => {
    const adb: AndroidAdbExecutor = async () => ({ exitCode: 1, stdout: '', stderr });

    await expect(
      listAndroidAppsWithAdb(adb, { filter: 'all', target: 'tv' }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { adbFailure },
    });
  },
);
