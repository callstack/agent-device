import { expect, test } from 'vitest';
import type { AndroidAdbExecutor } from './adb-executor.ts';
import { openAndroidAppWithAdb } from './app-control.ts';

function recordingAdb(): { adb: AndroidAdbExecutor; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  return {
    calls,
    adb: async (args) => {
      calls.push(args);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
}

test('openAndroidAppWithAdb launches the activity override as a package-relative component without CATEGORY_DEFAULT', async () => {
  const { adb, calls } = recordingAdb();
  await openAndroidAppWithAdb(adb, 'com.example.app', { activity: 'MainActivity' });
  expect(calls).toEqual([
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '-n',
      'com.example.app/.MainActivity',
    ],
  ]);
});

test('openAndroidAppWithAdb fails when explicit component am start exits 0 with an Error line', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    if (args.includes('-n')) {
      return {
        stdout:
          'Error type 3\nError: Activity class {com.example.app/.MainActivity} does not exist.\n',
        stderr: '',
        exitCode: 0,
      };
    }
    throw new Error(`Unexpected adb call: ${args.join(' ')}`);
  };
  await expect(
    openAndroidAppWithAdb(adb, 'com.example.app', { activity: 'MainActivity' }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      stdout: expect.stringContaining('Activity class'),
    },
  });
  expect(calls).toEqual([
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '-n',
      'com.example.app/.MainActivity',
    ],
  ]);
});

test('openAndroidAppWithAdb fails when fallback component am start exits 0 with an Error line', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    if (args.includes('resolve-activity')) {
      return { stdout: 'com.example.app/com.example.app.MainActivity\n', stderr: '', exitCode: 0 };
    }
    if (args.includes('-p')) {
      return {
        stdout: 'Error: Activity not started, unable to resolve Intent { pkg=com.example.app }\n',
        stderr: '',
        exitCode: 0,
      };
    }
    if (args.includes('-n')) {
      return {
        stdout:
          'Error type 3\nError: Activity class {com.example.app/com.example.app.MainActivity} does not exist.\n',
        stderr: '',
        exitCode: 0,
      };
    }
    throw new Error(`Unexpected adb call: ${args.join(' ')}`);
  };
  await expect(openAndroidAppWithAdb(adb, 'com.example.app')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      stdout: expect.stringContaining('Activity class'),
    },
  });
  expect(calls).toEqual([
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '-p',
      'com.example.app',
    ],
    [
      'shell',
      'cmd',
      'package',
      'resolve-activity',
      '--brief',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      'com.example.app',
    ],
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.MAIN',
      '-c',
      'android.intent.category.LAUNCHER',
      '-n',
      'com.example.app/com.example.app.MainActivity',
    ],
  ]);
});

test('openAndroidAppWithAdb refuses an activity outside the component grammar before any adb call', async () => {
  const { adb, calls } = recordingAdb();
  for (const activity of ['.Main;id', 'com..example/.Main', '']) {
    await expect(openAndroidAppWithAdb(adb, 'com.example.app', { activity })).rejects.toMatchObject(
      {
        code: 'INVALID_ARGS',
        details: { reason: 'invalid-android-activity-component', activity },
      },
    );
  }
  expect(calls).toEqual([]);
});
