import { withoutAndroidLaunchWait } from '@agent-device/test-kit';
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { closeAndroidApp, openAndroidApp } from '../app-lifecycle.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import './test-utils/android-host-test-setup.ts';
import { withFakeAdb } from './test-utils/fake-adb.ts';

test('closeAndroidApp waits until package is no longer foreground', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: (readonly string[])[] = [];
  let focusPolls = 0;

  await withAndroidAdbProvider(
    {
      exec: async (received) => {
        const args = withoutAndroidLaunchWait(received);
        calls.push(args);
        if (args.join(' ') === 'shell dumpsys window windows') {
          focusPolls += 1;
          return {
            stdout:
              focusPolls === 1
                ? 'mCurrentFocus=Window{42 u0 com.example.app/.MainActivity}\n'
                : 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n',
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async () => {},
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await closeAndroidApp(device, 'com.example.app'),
  );

  assert.deepEqual(calls, [
    ['shell', 'pidof', 'com.example.app'],
    ['shell', 'am', 'force-stop', 'com.example.app'],
    ['shell', 'dumpsys', 'window', 'windows'],
    ['shell', 'dumpsys', 'window', 'windows'],
    ['shell', 'dumpsys', 'window', 'windows'],
  ]);
});

test('closeAndroidApp returns after force-stop when package is already not foreground', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: (readonly string[])[] = [];

  await withAndroidAdbProvider(
    {
      exec: async (received) => {
        const args = withoutAndroidLaunchWait(received);
        calls.push(args);
        if (args.join(' ') === 'shell dumpsys window windows') {
          return {
            stdout: 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n',
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async () => {},
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await closeAndroidApp(device, 'com.example.app'),
  );

  assert.deepEqual(calls, [
    ['shell', 'pidof', 'com.example.app'],
    ['shell', 'am', 'force-stop', 'com.example.app'],
    ['shell', 'dumpsys', 'window', 'windows'],
    ['shell', 'dumpsys', 'window', 'windows'],
  ]);
});

test('closeAndroidApp waits until package process exits after force-stop', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: (readonly string[])[] = [];
  let processPolls = 0;

  await withAndroidAdbProvider(
    {
      exec: async (received) => {
        const args = withoutAndroidLaunchWait(received);
        calls.push(args);
        if (args.join(' ') === 'shell dumpsys window windows') {
          return {
            stdout: 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.join(' ') === 'shell pidof com.example.app') {
          processPolls += 1;
          const running = processPolls <= 2;
          return { stdout: running ? '12345\n' : '', stderr: '', exitCode: running ? 0 : 1 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async () => {},
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await closeAndroidApp(device, 'com.example.app'),
  );

  assert.deepEqual(calls, [
    ['shell', 'pidof', 'com.example.app'],
    ['shell', 'am', 'force-stop', 'com.example.app'],
    ['shell', 'dumpsys', 'window', 'windows'],
    ['shell', 'pidof', 'com.example.app'],
    ['shell', 'pidof', 'com.example.app'],
    ['shell', 'dumpsys', 'window', 'windows'],
  ]);
});

test('closeAndroidApp waits past 2s for a killed process that exits slowly', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          const running = args[1] === 'pidof' && Date.now() < 3_000;
          return {
            stdout:
              args[1] === 'dumpsys'
                ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
                : running
                  ? '12345\n'
                  : '',
            stderr: '',
            exitCode: args[1] === 'pidof' && !running ? 1 : 0,
          };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        await Promise.all([
          closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
          vi.runAllTimersAsync(),
        ]);
      },
    );
    assert.ok(Date.now() >= 3_000);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['foreground', 10_000, 1],
  ['exit', 10_000, 201],
] as const)(
  'closeAndroidApp refuses an exhausted %s fence',
  async (phase, timeoutMs, pidofCalls) => {
    vi.useFakeTimers();
    const calls: (readonly string[])[] = [];
    try {
      await withAndroidAdbProvider(
        {
          exec: async (received) => {
            const args = withoutAndroidLaunchWait(received);
            calls.push(args);
            const stopped = calls.some((call) => call[1] === 'am');
            const stdout =
              args[1] === 'pidof'
                ? phase === 'exit' || !stopped
                  ? '12345\n'
                  : ''
                : args[1] === 'dumpsys'
                  ? `mCurrentFocus=Window{42 u0 ${phase === 'foreground' ? 'com.example.app/.MainActivity' : 'com.android.launcher/.Launcher'}}\n`
                  : '';
            return { stdout, stderr: '', exitCode: 0 };
          },
        },
        { serial: ANDROID_EMULATOR.id },
        async () => {
          const rejection = assert.rejects(
            closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
            (error: unknown) => {
              assert.ok(error instanceof AppError);
              assert.equal(error.code, 'COMMAND_FAILED');
              assert.deepEqual(error.details, {
                reason: 'android-app-close-timeout',
                phase,
                packageName: 'com.example.app',
                timeoutMs,
                ...(phase === 'foreground'
                  ? {
                      initialProcessCount: 1,
                      foregroundObservations: [9750, 9800, 9850, 9900, 9950].map((ms) => ({
                        startMs: ms,
                        endMs: ms,
                        remainingMs: timeoutMs - ms,
                        result: 'target',
                      })),
                    }
                  : {}),
              });
              return true;
            },
          );
          await Promise.all([rejection, vi.runAllTimersAsync()]);
        },
      );
      assert.deepEqual(calls[1], ['shell', 'am', 'force-stop', 'com.example.app']);
      assert.equal(calls.filter((args) => args[1] === 'pidof').length, pidofCalls);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each([
  [2_000, true],
  [2_001, true],
  [9_999, true],
  [10_000, false],
  [10_001, false],
] as const)(
  'closeAndroidApp admits a foreground probe completing at %ims only within its fence (success=%s)',
  async (completionMs, succeeds) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      await withAndroidAdbProvider(
        {
          exec: async (received) => {
            const args = withoutAndroidLaunchWait(received);
            if (args[1] === 'dumpsys') {
              await new Promise((resolve) => setTimeout(resolve, completionMs - Date.now()));
            }
            return {
              stdout:
                args[1] === 'dumpsys'
                  ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
                  : '',
              stderr: '',
              exitCode: args[1] === 'pidof' ? 1 : 0,
            };
          },
        },
        { serial: ANDROID_EMULATOR.id },
        async () => {
          const close = closeAndroidApp(ANDROID_EMULATOR, 'com.example.app');
          const result = succeeds
            ? close
            : assert.rejects(close, (error: unknown) => {
                assert.ok(error instanceof AppError);
                assert.equal(error.code, 'COMMAND_FAILED');
                assert.equal(error.details?.reason, 'android-app-close-timeout');
                assert.equal(error.details?.phase, 'foreground');
                assert.equal(error.details?.timeoutMs, 10_000);
                assert.deepEqual(normalizeError(error).details?.foregroundObservations, [
                  { startMs: 0, endMs: completionMs, remainingMs: 0, result: 'other' },
                ]);
                return true;
              });
          await Promise.all([result, vi.runAllTimersAsync()]);
        },
      );
    } finally {
      vi.useRealTimers();
    }
  },
);

test('openAndroidApp relaunches as soon as a slow app leaves the foreground', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const launches: number[] = [];
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          if (args[2] === 'start') launches.push(Date.now());
          const focus =
            Date.now() < 3_000 ? 'com.example.app/.MainActivity' : 'com.android.launcher/.Launcher';
          return {
            stdout: args[1] === 'dumpsys' ? `mCurrentFocus=Window{42 u0 ${focus}}\n` : '',
            stderr: '',
            exitCode: 0,
          };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        await Promise.all([
          openAndroidApp(ANDROID_EMULATOR, 'com.example.app', { terminateRunningApp: true }),
          vi.runAllTimersAsync(),
        ]);
      },
    );
    assert.deepEqual(launches, [3_000]);
  } finally {
    vi.useRealTimers();
  }
});

test('openAndroidApp refuses to relaunch a package whose stop fence expires', async () => {
  vi.useFakeTimers();
  const calls: (readonly string[])[] = [];
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          calls.push(args);
          const stdout =
            args[1] === 'dumpsys'
              ? 'mCurrentFocus=Window{42 u0 com.example.app/.MainActivity}\n'
              : '';
          return { stdout, stderr: '', exitCode: 0 };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        const rejection = assert.rejects(
          openAndroidApp(ANDROID_EMULATOR, 'com.example.app', { terminateRunningApp: true }),
          (error: unknown) =>
            error instanceof AppError &&
            error.details?.reason === 'android-app-close-timeout' &&
            error.details?.phase === 'foreground',
        );
        await Promise.all([rejection, vi.runAllTimersAsync()]);
      },
    );
    assert.deepEqual(calls[1], ['shell', 'am', 'force-stop', 'com.example.app']);
    assert.equal(calls.filter((args) => args[2] === 'start').length, 0, 'no launch after refusal');
  } finally {
    vi.useRealTimers();
  }
});

test('openAndroidApp relaunches a package that Android restarts right after the stop', async () => {
  vi.useFakeTimers();
  const calls: (readonly string[])[] = [];
  let pidofReads = 0;
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          calls.push(args);
          const stdout =
            args[1] === 'pidof'
              ? pidofReads++ === 0
                ? '12345\n'
                : '67890\n'
              : args[1] === 'dumpsys'
                ? 'mCurrentFocus=Window{42 u0 com.android.launcher/.Launcher}\n'
                : '';
          return { stdout, stderr: '', exitCode: 0 };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        await Promise.all([
          openAndroidApp(ANDROID_EMULATOR, 'com.example.app', { terminateRunningApp: true }),
          vi.runAllTimersAsync(),
        ]);
      },
    );
    assert.equal(calls.filter((args) => args[2] === 'start').length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  [9_999, true, 2],
  [10_000, false, 2],
  [10_001, false, 2],
] as const)(
  'closeAndroidApp admits a killed-process exit probe completing at %ims only within its fence (success=%s)',
  async (completionMs, succeeds, expectedProcessPolls) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let processPolls = 0;
    try {
      await withAndroidAdbProvider(
        {
          exec: async (received) => {
            const args = withoutAndroidLaunchWait(received);
            if (args[1] === 'pidof') processPolls += 1;
            if (args[1] === 'pidof' && processPolls === 2) {
              await new Promise((resolve) => setTimeout(resolve, completionMs - Date.now()));
            }
            const running = args[1] === 'pidof' && processPolls === 1;
            return {
              stdout:
                args[1] === 'dumpsys'
                  ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
                  : running
                    ? '12345\n'
                    : '',
              stderr: '',
              exitCode: args[1] === 'pidof' && !running ? 1 : 0,
            };
          },
        },
        { serial: ANDROID_EMULATOR.id },
        async () => {
          const close = closeAndroidApp(ANDROID_EMULATOR, 'com.example.app');
          const result = succeeds
            ? close
            : assert.rejects(close, (error: unknown) => {
                assert.ok(error instanceof AppError);
                assert.deepEqual(error.details, {
                  reason: 'android-app-close-timeout',
                  phase: 'exit',
                  packageName: 'com.example.app',
                  timeoutMs: 10_000,
                });
                return true;
              });
          await Promise.all([result, vi.runAllTimersAsync()]);
        },
      );
      assert.equal(processPolls, expectedProcessPolls);
    } finally {
      vi.useRealTimers();
    }
  },
);

test('closeAndroidApp accepts a new process once the killed ones have exited', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const calls: (readonly string[])[] = [];
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          calls.push(args);
          // Android starts a new Settings process (67890) for a background client after the stop and
          // keeps it, while the process that ran before the close (12345) exits within 500ms.
          const stopped = calls.some((call) => call[1] === 'am');
          const pids = !stopped ? '12345' : Date.now() < 500 ? '12345 67890' : '67890';
          return {
            stdout:
              args[1] === 'dumpsys'
                ? 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n'
                : args[1] === 'pidof'
                  ? `${pids}\n`
                  : '',
            stderr: '',
            exitCode: 0,
          };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        await Promise.all([
          closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
          vi.runAllTimersAsync(),
        ]);
      },
    );
    assert.equal(calls.at(-1)?.[1], 'dumpsys', 'the foreground check ran last');
    assert.ok(Date.now() < 2_000, 'a new process is not waited out');
  } finally {
    vi.useRealTimers();
  }
});

test('closeAndroidApp refuses a new process that is foreground once the killed ones have exited', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          const focus =
            Date.now() < 100 ? 'com.android.launcher/.Launcher' : 'com.example.app/.MainActivity';
          return {
            stdout:
              args[1] === 'dumpsys'
                ? `mCurrentFocus=Window{43 u0 ${focus}}\n`
                : args[1] === 'pidof'
                  ? Date.now() < 100
                    ? '12345\n'
                    : '67890\n'
                  : '',
            stderr: '',
            exitCode: 0,
          };
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        const rejection = assert.rejects(
          closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
          (error: unknown) =>
            error instanceof AppError &&
            error.details?.reason === 'android-app-close-timeout' &&
            error.details?.phase === 'foreground',
        );
        await Promise.all([rejection, vi.runAllTimersAsync()]);
      },
    );
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['an adb error', async () => ({ stdout: '', stderr: 'error: closed', exitCode: 255 })],
  [
    'non-pid output',
    async () => ({ stdout: '/system/bin/sh: pidof: not found\n', stderr: '', exitCode: 0 }),
  ],
  [
    'an exec timeout',
    async () => {
      throw new AppError('COMMAND_FAILED', 'adb timed out after 2000ms', { timeoutMs: 2_000 });
    },
  ],
] as const)(
  'closeAndroidApp refuses to force-stop when pidof answers with %s',
  async (_, pidof) => {
    const calls: (readonly string[])[] = [];
    await withAndroidAdbProvider(
      {
        exec: async (received) => {
          const args = withoutAndroidLaunchWait(received);
          calls.push(args);
          return await pidof();
        },
      },
      { serial: ANDROID_EMULATOR.id },
      async () => {
        await assert.rejects(
          closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
          (error: unknown) =>
            error instanceof AppError &&
            error.details?.reason === 'android-process-probe-unavailable',
        );
      },
    );
    assert.deepEqual(calls, [['shell', 'pidof', 'com.example.app']]);
  },
);

test('closeAndroidApp reports an unanswered pidof after force-stop instead of an exit timeout', async () => {
  let pidofCalls = 0;
  await withAndroidAdbProvider(
    {
      exec: async (received) => {
        const args = withoutAndroidLaunchWait(received);
        if (args[1] === 'dumpsys') {
          return {
            stdout: 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}\n',
            stderr: '',
            exitCode: 0,
          };
        }
        if (args[1] !== 'pidof') return { stdout: '', stderr: '', exitCode: 0 };
        pidofCalls += 1;
        return pidofCalls === 1
          ? { stdout: '12345\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: 'error: device offline', exitCode: 1 };
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await assert.rejects(
        closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
        (error: unknown) =>
          error instanceof AppError &&
          error.details?.reason === 'android-process-probe-unavailable',
      );
    },
  );
  assert.equal(pidofCalls, 2);
});

test('foreground probe failure retains bounded history in request diagnostics and rethrows the original error', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { withDiagnosticsScope, flushDiagnosticsToSessionFile } =
    await import('@agent-device/host-kit/diagnostics');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { mkdtempForTestSync } = await import('@agent-device/test-kit');
  const logPath = path.join(mkdtempForTestSync('foreground-fence'), 'request.ndjson');
  const cause = new Error('underlying failure');
  const failure = new AppError('COMMAND_FAILED', 'probe failed', { reason: 'probe-failed' }, cause);
  let probes = 0;
  try {
    await withDiagnosticsScope({ logPath }, async () => {
      await withAndroidAdbProvider(
        {
          exec: async (received) => {
            const args = withoutAndroidLaunchWait(received);
            if (args[1] === 'dumpsys' && ++probes === 7) throw failure;
            return {
              stdout:
                args[1] === 'dumpsys'
                  ? 'mCurrentFocus=Window{42 u0 com.example.app/.Main}\n'
                  : '123\n',
              stderr: '',
              exitCode: 0,
            };
          },
        },
        { serial: ANDROID_EMULATOR.id },
        async () => {
          const rejected = assert.rejects(
            closeAndroidApp(ANDROID_EMULATOR, 'com.example.app'),
            (error: unknown) => {
              assert.equal(error, failure);
              assert.equal(failure.cause, cause);
              assert.equal(failure.details?.reason, 'probe-failed');
              return true;
            },
          );
          await Promise.all([rejected, vi.runAllTimersAsync()]);
        },
      );
      flushDiagnosticsToSessionFile({ force: true });
    });
    const events = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const event = events.find((item) => item.phase === 'android_close_foreground_fence');
    assert.deepEqual(event.data, {
      initialProcessCount: 1,
      observations: [
        ...[100, 150, 200, 250].map((ms) => ({
          startMs: ms,
          endMs: ms,
          remainingMs: 10_000 - ms,
          result: 'target',
        })),
        { startMs: 300, endMs: 300, remainingMs: 9700, result: 'error' },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});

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
