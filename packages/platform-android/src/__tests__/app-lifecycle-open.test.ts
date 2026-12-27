import { test } from 'vitest';
import assert from 'node:assert/strict';
import { listAndroidApps, openAndroidApp } from '../app-lifecycle.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { assertRejectsAppError } from './test-utils/app-error.ts';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { withFakeAdb, fakeActivityQuery, type FakeAdbResponse } from './test-utils/fake-adb.ts';

test('openAndroidApp rejects activity override for deep link URLs', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };

  await assertRejectsAppError(
    () => openAndroidApp(device, '  https://example.com/path  ', { activity: '.MainActivity' }),
    { code: 'INVALID_ARGS' },
  );
});

test('openAndroidApp ensures Android reverse before localhost deep link launch', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: Array<
    | { kind: 'exec'; args: readonly string[] }
    | { kind: 'reverse'; local: string; remote: string; ownerId?: string }
  > = [];

  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        calls.push({ kind: 'exec', args });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async (mapping) => {
          calls.push({
            kind: 'reverse',
            local: mapping.local,
            remote: mapping.remote,
            ownerId: mapping.ownerId,
          });
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await openAndroidApp(device, 'exp://127.0.0.1:8083'),
  );

  assert.deepEqual(calls, [
    { kind: 'reverse', local: 'tcp:8083', remote: 'tcp:8083', ownerId: 'localhost-url' },
    {
      kind: 'exec',
      args: [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'exp://127.0.0.1:8083',
      ],
    },
  ]);
});

test('openAndroidApp keeps the typed reason of a refused localhost reverse', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const launches: (readonly string[])[] = [];

  await assert.rejects(
    () =>
      withAndroidAdbProvider(
        {
          exec: async (args) => {
            launches.push(args);
            return { stdout: '', stderr: '', exitCode: 0 };
          },
          reverse: {
            ensure: async () => {
              throw new AppError('COMMAND_FAILED', 'already mapped', {
                reason: 'android_port_reverse_rebind_refused',
              });
            },
            remove: async () => {},
            removeAllOwned: async () => {},
          },
        },
        { serial: 'emulator-5554' },
        async () => await openAndroidApp(device, 'exp://127.0.0.1:8081'),
      ),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'android_port_reverse_rebind_refused',
  );
  assert.deepEqual(launches, []);
});

test('openAndroidApp ensures Android reverse before localhost app-bound deep link launch', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: Array<
    { kind: 'exec'; args: readonly string[] } | { kind: 'reverse'; local: string; remote: string }
  > = [];

  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        calls.push({ kind: 'exec', args });
        return {
          stdout: args.join(' ') === 'shell pm list packages' ? 'package:com.example.app\n' : '',
          stderr: '',
          exitCode: 0,
        };
      },
      reverse: {
        ensure: async (mapping) => {
          calls.push({ kind: 'reverse', local: mapping.local, remote: mapping.remote });
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () =>
      await openAndroidApp(device, 'com.example.app', { url: 'http://localhost:8081/status' }),
  );

  assert.deepEqual(calls, [
    { kind: 'reverse', local: 'tcp:8081', remote: 'tcp:8081' },
    {
      kind: 'exec',
      args: [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'http://localhost:8081/status',
        '-p',
        'com.example.app',
      ],
    },
  ]);
});

test('openAndroidApp ensures Android reverse before IPv6 localhost deep link launch', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };
  const calls: Array<
    { kind: 'exec'; args: readonly string[] } | { kind: 'reverse'; local: string; remote: string }
  > = [];

  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        calls.push({ kind: 'exec', args });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async (mapping) => {
          calls.push({ kind: 'reverse', local: mapping.local, remote: mapping.remote });
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await openAndroidApp(device, 'http://[::1]:8081/status'),
  );

  assert.deepEqual(calls, [
    { kind: 'reverse', local: 'tcp:8081', remote: 'tcp:8081' },
    {
      kind: 'exec',
      args: [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        "'http://[::1]:8081/status'",
      ],
    },
  ]);
});

test('openAndroidApp leaves localhost deep links without a port unchanged', async () => {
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
      exec: async (args) => {
        calls.push(args);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async () => {
          throw new Error('reverse should not run without a URL port');
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await openAndroidApp(device, 'http://localhost/path'),
  );

  assert.deepEqual(calls, [
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      'http://localhost/path',
    ],
  ]);
});

test('openAndroidApp leaves non-localhost deep links unchanged', async () => {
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
      exec: async (args) => {
        calls.push(args);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      reverse: {
        ensure: async () => {
          throw new Error('reverse should not run for remote URLs');
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => await openAndroidApp(device, 'https://example.com:8083/path'),
  );

  assert.deepEqual(calls, [
    [
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      'https://example.com:8083/path',
    ],
  ]);
});

test('openAndroidApp reports localhost reverse failures with port context', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };

  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        throw new Error(`unexpected adb exec: ${args.join(' ')}`);
      },
      reverse: {
        ensure: async () => {
          throw new Error('bridge unavailable');
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: 'emulator-5554' },
    async () => {
      await assert.rejects(
        () => openAndroidApp(device, 'http://localhost:8081'),
        (error: unknown) => {
          assert.equal(error instanceof AppError, true);
          assert.equal((error as AppError).code, 'COMMAND_FAILED');
          assert.match((error as Error).message, /tcp:8081/);
          assert.match((error as Error).message, /reverse/i);
          return true;
        },
      );
    },
  );
});

test('openAndroidApp types a failed localhost reverse and keeps its adb classification', async () => {
  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        throw new Error(`unexpected adb exec: ${args.join(' ')}`);
      },
      reverse: {
        ensure: async () => {
          throw new AppError('COMMAND_FAILED', 'Failed to ensure Android port reverse tcp:8085', {
            stderr: 'error: closed',
            exitCode: 1,
            adbFailure: 'connection_dropped',
          });
        },
        remove: async () => {},
        removeAllOwned: async () => {},
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await assert.rejects(
        () => openAndroidApp(ANDROID_EMULATOR, 'demo://localhost:8085/home'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.equal(error.details?.reason, 'android-localhost-reverse-failed');
          assert.equal(error.details?.phase, 'localhost-reverse');
          assert.equal(error.details?.adbFailure, 'connection_dropped');
          assert.equal(error.details?.exitCode, 1);
          return true;
        },
      );
    },
  );
});

test('openAndroidApp types a failed am start of a launch URL and keeps its adb evidence', async () => {
  const details = { exitCode: 1, adbFailure: 'connection_dropped', hint: 'Retry the connection.' };
  await withAndroidAdbProvider(
    {
      exec: async (args) => {
        if (args.includes('start')) throw new AppError('COMMAND_FAILED', 'adb exited', details);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await assert.rejects(
        () => openAndroidApp(ANDROID_EMULATOR, 'com.example.app', { url: 'demo://home' }),
        {
          code: 'COMMAND_FAILED',
          message: 'adb exited',
          details: { ...details, reason: 'android-app-launch-failed', phase: 'app-launch' },
        },
      );
    },
  );
});

test('openAndroidApp binds deep link URLs to the requested package', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', { url: 'example://bottom-tabs' });
    assert.deepEqual(calls, [
      [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'example://bottom-tabs',
        '-p',
        'com.example.app',
      ],
    ]);
  });
});

test('openAndroidApp starts the launcher activity it reads for the package', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    assert.deepEqual(await openAndroidApp(device, 'com.example.app'), {
      launchedAppBundleId: undefined,
    });
    assert.deepEqual(calls, [
      activityQueryCall('INFO', 'com.example.app'),
      activityQueryCall('LAUNCHER', 'com.example.app'),
      // A device of unknown form factor also reads the TV category.
      activityQueryCall('LEANBACK_LAUNCHER', 'com.example.app'),
      componentLaunchCall('LAUNCHER', 'com.example.app/.Main'),
    ]);
  });
});

test('openAndroidApp has am force-stop the resolved intent handler when terminating a running app', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'settings', { terminateRunningApp: true });
    assert.deepEqual(calls, [
      ['shell', 'am', 'start', '-W', '-S', '-a', 'android.settings.SETTINGS'],
    ]);
  });
});

test('openAndroidApp returns the package am start reports it launched', async () => {
  const launched = (args: readonly string[]): FakeAdbResponse | undefined =>
    args[2] === 'start'
      ? 'Starting: Intent { act=android.settings.SETTINGS }\nStatus: ok\nLaunchState: COLD\nActivity: com.android.settings/.homepage.SettingsHomepageActivity\nTotalTime: 412'
      : undefined;
  await withFakeAdb(launched, async ({ device }) => {
    assert.deepEqual(await openAndroidApp(device, 'settings'), {
      launchedAppBundleId: 'com.android.settings',
    });
  });
  await withFakeAdb(androidOpenFakeAdb, async ({ device }) => {
    assert.equal((await openAndroidApp(device, 'settings')).launchedAppBundleId, undefined);
  });
});

test('openAndroidApp stops the bound package before an app-bound deep link when terminating', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', {
      url: 'example://bottom-tabs',
      terminateRunningApp: true,
    });
    assert.deepEqual(calls.slice(0, 2), [
      ['shell', 'pidof', 'com.example.app'],
      ['shell', 'am', 'force-stop', 'com.example.app'],
    ]);
    assert.deepEqual(calls.at(-1)?.slice(0, 4), ['shell', 'am', 'start', '-W']);
  });
});

test('openAndroidApp stops a resolved package before launching it when terminating a running app', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', { terminateRunningApp: true });
    assert.deepEqual(calls.slice(0, 2), [
      ['shell', 'pidof', 'com.example.app'],
      ['shell', 'am', 'force-stop', 'com.example.app'],
    ]);
    assert.deepEqual(calls.at(-1)?.slice(0, 4), ['shell', 'am', 'start', '-W']);
    assert.equal(calls.filter((call) => call[2] === 'start').length, 1);
  });
});

test('openAndroidApp appends launchArgs to am start when launching by package', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', {
      launchArgs: ['--es', 'screen', 'home', '--ez', 'fresh', 'true'],
    });
    assert.deepEqual(calls.slice(3), [
      [
        ...componentLaunchCall('LAUNCHER', 'com.example.app/.Main'),
        '--es',
        'screen',
        'home',
        '--ez',
        'fresh',
        'true',
      ],
    ]);
  });
});

test('openAndroidApp appends launchArgs to am start when activity override is set', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', {
      activity: '.MainActivity',
      launchArgs: ['--es', 'mode', 'debug'],
    });
    assert.deepEqual(calls, [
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
        '--es',
        'mode',
        'debug',
      ],
    ]);
  });
});

test('openAndroidApp refuses an activity outside the component grammar before any adb call', async () => {
  const calls: (readonly string[])[] = [];
  const device: DeviceInfo = { ...ANDROID_EMULATOR, booted: false };

  for (const activity of [
    '.Main;id',
    '.Main $(id)',
    'com.example.app/.Main`id`',
    "com.example.app/.Main' -e x y",
    'com.example.app/.Main\nreboot',
    'com.example.app//.Main',
    'com..example/.Main',
    '9com.example/.Main',
    '',
  ]) {
    await withAndroidAdbProvider(
      {
        exec: async (args) => {
          calls.push(args);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      },
      { serial: device.id },
      async () =>
        await assertRejectsAppError(() => openAndroidApp(device, 'com.example.app', { activity }), {
          code: 'INVALID_ARGS',
          reason: 'invalid-android-activity-component',
        }),
    );
  }
  assert.deepEqual(calls, []);
});

test('openAndroidApp accepts a fully qualified nested-class activity component', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', {
      activity: 'com.example.app/com.example.app.Outer$Inner_2',
    });
    assert.equal(calls.at(-1)?.at(-1), `'com.example.app/com.example.app.Outer$Inner_2'`);
  });
});

test('openAndroidApp appends launchArgs to am start for deep link URL opens', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'myapp://item/42', {
      launchArgs: ['--es', 'ref', 'campaign'],
    });
    assert.deepEqual(calls, [
      [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'myapp://item/42',
        '--es',
        'ref',
        'campaign',
      ],
    ]);
  });
});

test('openAndroidApp quotes deep link URL shell characters', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'myapp://item/42?event=cold.start&source=smoke');
    assert.deepEqual(calls, [
      [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        "'myapp://item/42?event=cold.start&source=smoke'",
      ],
    ]);
  });
});

test('openAndroidApp appends launchArgs to am start for app-bound URL opens', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', {
      url: 'https://example.com/promo',
      launchArgs: ['--es', 'ref', 'campaign'],
    });
    assert.deepEqual(calls, [
      [
        'shell',
        'am',
        'start',
        '-W',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'https://example.com/promo',
        '-p',
        'com.example.app',
        '--es',
        'ref',
        'campaign',
      ],
    ]);
  });
});

test('openAndroidApp shell-quotes launchArgs containing JSON or shell metacharacters', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    // Value contains characters the device shell would otherwise re-interpret:
    // `#` (comment), `;` (statement separator), `&` (background), `*` (glob),
    // ` ` (word separator), `\` (escape).
    const jsonPayload = '{"a":"x #y;z&w","b":"path/*"}';
    await openAndroidApp(device, 'com.example.app', {
      launchArgs: ['--es', 'EXTRA_CONFIG', jsonPayload],
    });
    // `--es` and the safe extra key pass through unquoted; the JSON value
    // is single-quoted so `adb shell` re-tokenisation preserves it.
    assert.deepEqual(calls.slice(3), [
      [
        ...componentLaunchCall('LAUNCHER', 'com.example.app/.Main'),
        '--es',
        'EXTRA_CONFIG',
        `'${jsonPayload}'`,
      ],
    ]);
  });
});

test('openAndroidApp normalizes missing package launch failures into APP_NOT_INSTALLED', async () => {
  await withFakeAdb(
    (args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        // The launch call site does not pass allowFailure, so withFakeAdb
        // itself surfaces this nonzero exit as the production-shaped thrown
        // COMMAND_FAILED (androidAdbResultError) — no hand-modeled error.
        return { stderr: 'Error: Activity class does not exist.', exitCode: 1 };
      }
      if (args[0] === 'shell' && args[1] === 'pm' && args[2] === 'path') {
        // Probed with allowFailure: a returned nonzero result is the real shape.
        return { stderr: 'Error: unknown package: com.example.missing', exitCode: 1 };
      }
      return undefined;
    },
    async ({ device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.missing', { activity: '.MainActivity' }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'APP_NOT_INSTALLED');
          assert.match(String(error.details?.hint ?? ''), /agent-device apps --platform android/);
          return true;
        },
      );
    },
  );
});

test('openAndroidApp uses LEANBACK category for Android TV targets', async () => {
  await withFakeAdb(
    (args) =>
      fakeActivityQuery(args, undefined, 'android.intent.category.LEANBACK_LAUNCHER') ??
      'Status: ok',
    async ({ calls, device }) => {
      await openAndroidApp(device, 'com.example.tvapp');
      assert.deepEqual(calls, [
        activityQueryCall('LEANBACK_LAUNCHER', 'com.example.tvapp'),
        activityQueryCall('INFO', 'com.example.tvapp'),
        activityQueryCall('LAUNCHER', 'com.example.tvapp'),
        componentLaunchCall('LEANBACK_LAUNCHER', 'com.example.tvapp/.Main'),
      ]);
    },
    { device: { ...ANDROID_EMULATOR, target: 'tv' } },
  );
});

test('openAndroidApp opens a TV app without a LEANBACK activity under LAUNCHER', async () => {
  // Fire OS apps can declare only a phone launcher activity.
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp({ ...device, target: 'tv' }, 'com.example.tvapp');
    assert.deepEqual(calls.at(-1), componentLaunchCall('LAUNCHER', 'com.example.tvapp/.Main'));
  });
});

test('openAndroidApp starts the first of several launcher activities and reports the others', async () => {
  const launchers = [
    'com.example.app/.Main',
    'com.example.app/leakcanary.internal.activity.LeakLauncherActivity',
    'com.example.app/.Second',
  ];
  await withFakeAdb(
    (args) => fakeActivityQuery(args, launchers) ?? 'Status: ok',
    async ({ calls, device }) => {
      assert.deepEqual(
        (await openAndroidApp(device, 'com.example.app')).otherLauncherActivities,
        launchers.slice(1),
      );
      assert.deepEqual(calls.at(-1), componentLaunchCall('LAUNCHER', 'com.example.app/.Main'));
    },
  );
});

test('openAndroidApp prefers the INFO activity, as the platform launch intent does', async () => {
  const launchers = ['com.example.app/.Main', 'com.example.app/.Second'];
  await withFakeAdb(
    (args) => {
      if (args.includes('android.intent.category.INFO')) {
        return fakeActivityQuery(args, ['com.example.app/.Front'], 'android.intent.category.INFO');
      }
      return fakeActivityQuery(args, launchers) ?? 'Status: ok';
    },
    async ({ calls, device }) => {
      assert.deepEqual(
        (await openAndroidApp(device, 'com.example.app')).otherLauncherActivities,
        launchers,
      );
      assert.deepEqual(calls.at(-1), componentLaunchCall('INFO', 'com.example.app/.Front'));
    },
  );
});

test('openAndroidApp names the one launcher activity an INFO activity stands in front of', async () => {
  await withFakeAdb(
    (args) => {
      if (args.includes('android.intent.category.INFO')) {
        return fakeActivityQuery(args, ['com.example.app/.Front'], 'android.intent.category.INFO');
      }
      return fakeActivityQuery(args) ?? 'Status: ok';
    },
    async ({ device }) => {
      assert.deepEqual((await openAndroidApp(device, 'com.example.app')).otherLauncherActivities, [
        'com.example.app/.Main',
      ]);
    },
  );
});

test('openAndroidApp names the TV and the phone launcher activities of a TV app', async () => {
  await withFakeAdb(
    (args) =>
      (args.includes('android.intent.category.LEANBACK_LAUNCHER')
        ? fakeActivityQuery(
            args,
            ['com.example.tvapp/.Tv'],
            'android.intent.category.LEANBACK_LAUNCHER',
          )
        : fakeActivityQuery(args, ['com.example.tvapp/.Phone'])) ?? 'Status: ok',
    async ({ device }) => {
      assert.deepEqual(
        (await openAndroidApp(device, 'com.example.tvapp')).otherLauncherActivities,
        ['com.example.tvapp/.Phone'],
      );
    },
    { device: { ...ANDROID_EMULATOR, target: 'tv' } },
  );
});

// Android 6 has no `cmd`, and its adb reports exit 0 for the missing command.
test.each([
  ['a missing command on Android 6', { stdout: '/system/bin/sh: cmd: not found\n', exitCode: 0 }],
  ['a missing command', { stderr: '/system/bin/sh: cmd: not found\n', exitCode: 127 }],
])('openAndroidApp launches by package when the query is unanswered: %s', async (_label, read) => {
  await withFakeAdb(
    (args) => (args.includes('query-activities') ? read : 'Status: ok'),
    async ({ calls, device }) => {
      await openAndroidApp({ ...device, target: 'mobile' }, 'com.example.app');
      assert.deepEqual(calls.at(-1), [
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
      ]);
    },
  );
});

test('openAndroidApp lets am decide when launch arguments may name the target', async () => {
  await withFakeAdb(
    (args) => (args.includes('query-activities') ? 'No activities found' : 'Status: ok'),
    async ({ calls, device }) => {
      await openAndroidApp(device, 'com.example.app', {
        launchArgs: ['-n', 'com.example.app/.Debug'],
      });
      assert.deepEqual(calls.at(-1)?.slice(-4), [
        '-p',
        'com.example.app',
        '-n',
        'com.example.app/.Debug',
      ]);
    },
  );
});

test.each([
  ['package:/data/app/base.apk', 'COMMAND_FAILED'],
  ['', 'APP_NOT_INSTALLED'],
])(
  'openAndroidApp reports the am start failure of an unanswered launch (pm path "%s")',
  async (path, code) => {
    await withFakeAdb(
      (args) => {
        if (args[1] === 'pm') return path;
        if (args[1] === 'cmd') return '/system/bin/sh: cmd: not found';
        return 'Error: Activity not started, unable to resolve Intent';
      },
      async ({ device }) => {
        await assert.rejects(openAndroidApp(device, 'com.example.app'), (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, code);
          if (code === 'COMMAND_FAILED') {
            assert.match(String(error.details?.stdout), /unable to resolve Intent/);
          }
          return true;
        });
      },
    );
  },
);

test('openAndroidApp reads the launcher activities of the user the launch args name', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app', { launchArgs: ['--user', '10'] });
    assert.deepEqual(calls[1], activityQueryCall('LAUNCHER', 'com.example.app', ['--user', '10']));
  });
});

test.each([
  ['package:/data/app/base.apk', 'COMMAND_FAILED'],
  ['', 'APP_NOT_INSTALLED'],
])(
  'openAndroidApp launches nothing without a launcher activity (pm path "%s")',
  async (path, code) => {
    await withFakeAdb(
      (args) => (args[1] === 'pm' ? path : 'No activities found'),
      async ({ calls, device }) => {
        await assert.rejects(openAndroidApp(device, 'com.example.app'), { code });
        assert.equal(calls.filter((args) => args[2] === 'start').length, 0);
      },
    );
  },
);

test('openAndroidApp throws when component am start exits 0 with an Error line', async () => {
  await withFakeAdb(
    (args) => {
      if (args[1] === 'pm') return 'package:/data/app/base.apk';
      return (
        fakeActivityQuery(args) ??
        'Error type 3\nError: Activity class {com.example.app/.Main} does not exist.'
      );
    },
    async ({ device }) => {
      await assert.rejects(openAndroidApp(device, 'com.example.app'), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'COMMAND_FAILED');
        assert.match(String(error.details?.stdout ?? ''), /Activity class/);
        return true;
      });
    },
  );
});

test('openAndroidApp throws when activity override am start exits 0 with an Error line', async () => {
  await withFakeAdb(
    (args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        return [
          'Error type 3',
          'Error: Activity class {com.example.app/.MissingActivity} does not exist.',
        ].join('\n');
      }
      if (args[0] === 'shell' && args[1] === 'pm' && args[2] === 'path') {
        return 'package:/data/app/com.example.app/base.apk';
      }
      return undefined;
    },
    async ({ device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.app', { activity: '.MissingActivity' }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(String(error.details?.stdout ?? ''), /Activity class/);
          return true;
        },
      );
    },
  );
});

test('listAndroidApps on a TV target queries LEANBACK_LAUNCHER then LAUNCHER', async () => {
  await withFakeAdb(
    (args) => {
      if (args.includes('query-activities')) {
        return args.includes('android.intent.category.LAUNCHER')
          ? 'com.example.fireosapp/.MainActivity\n'
          : '';
      }
      return undefined;
    },
    async ({ calls, device }) => {
      const apps = await listAndroidApps(device, 'all');
      assert.deepEqual(apps, [{ package: 'com.example.fireosapp', name: 'Fireosapp' }]);
      const queriedCategories = calls
        .filter((call) => call.includes('query-activities'))
        .map((call) => call.at(-1));
      assert.deepEqual(queriedCategories, [
        'android.intent.category.LEANBACK_LAUNCHER',
        'android.intent.category.LAUNCHER',
      ]);
    },
    { device: { ...ANDROID_EMULATOR, target: 'tv' } },
  );
});

// In-process replacement for the old PATH-stub default adb script: any `am start` succeeds, the
// package has one launcher activity, and everything else is empty success.
function androidOpenFakeAdb(args: readonly string[]): FakeAdbResponse | undefined {
  if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') return 'Status: ok';
  return fakeActivityQuery(args);
}

function activityQueryCall(category: string, packageName: string, user: string[] = []): string[] {
  return [
    'shell',
    'cmd',
    'package',
    'query-activities',
    '--brief',
    ...user,
    '-a',
    'android.intent.action.MAIN',
    '-c',
    `android.intent.category.${category}`,
    packageName,
  ];
}

function componentLaunchCall(category: string, component: string): string[] {
  return [
    'shell',
    'am',
    'start',
    '-W',
    '-a',
    'android.intent.action.MAIN',
    '-c',
    `android.intent.category.${category}`,
    '-n',
    component,
  ];
}
