import { test } from 'vitest';
import assert from 'node:assert/strict';
import { listAndroidApps, openAndroidApp } from '../app-lifecycle.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { assertRejectsAppError } from './test-utils/app-error.ts';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import { withFakeAdb, type FakeAdbResponse } from './test-utils/fake-adb.ts';

test('openAndroidApp rejects activity override for deep link URLs', async () => {
  const device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  };

  await assertRejectsAppError(
    () => openAndroidApp(device, '  https://example.com/path  ', '.MainActivity'),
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

test('openAndroidApp default launch uses -p package flag', async () => {
  await withFakeAdb(androidOpenFakeAdb, async ({ calls, device }) => {
    await openAndroidApp(device, 'com.example.app');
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
        '-p',
        'com.example.app',
      ],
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
    assert.equal(await openAndroidApp(device, 'settings'), 'com.android.settings');
  });
  await withFakeAdb(androidOpenFakeAdb, async ({ device }) => {
    assert.equal(await openAndroidApp(device, 'settings'), undefined);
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
        '-p',
        'com.example.app',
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
        '-p',
        'com.example.app',
        '--es',
        'EXTRA_CONFIG',
        `'${jsonPayload}'`,
      ],
    ]);
  });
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
        openAndroidApp(device, 'com.example.missing', '.MainActivity'),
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
    androidOpenFakeAdb,
    async ({ calls, device }) => {
      await openAndroidApp(device, 'com.example.tvapp');
      assert.deepEqual(calls, [
        [
          'shell',
          'am',
          'start',
          '-W',
          '-a',
          'android.intent.action.MAIN',
          '-c',
          'android.intent.category.LEANBACK_LAUNCHER',
          '-p',
          'com.example.tvapp',
        ],
      ]);
    },
    { device: { ...ANDROID_EMULATOR, target: 'tv' } },
  );
});

test('openAndroidApp fallback resolve-activity includes MAIN/LAUNCHER flags', async () => {
  await withFakeAdb(
    (args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        // First am start (with -p) outputs error but exits 0 (real Android behavior)
        if (args.includes('-p')) {
          return [
            'Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] pkg=com.microsoft.office.outlook }',
            'Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] flg=0x10000000 pkg=com.microsoft.office.outlook }',
          ].join('\n');
        }
        return 'Status: ok';
      }
      // resolve-activity returns correct launcher component
      if (
        args[0] === 'shell' &&
        args[1] === 'cmd' &&
        args[2] === 'package' &&
        args[3] === 'resolve-activity'
      ) {
        return [
          'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
          'com.microsoft.office.outlook/com.microsoft.office.outlook.ui.miit.MiitLauncherActivity',
        ].join('\n');
      }
      return undefined;
    },
    async ({ calls, device }) => {
      await openAndroidApp(device, 'com.microsoft.office.outlook');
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
          '-p',
          'com.microsoft.office.outlook',
        ],
        // resolve-activity was called with MAIN/LAUNCHER flags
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
          'com.microsoft.office.outlook',
        ],
        // Fallback launch used the resolved component without CATEGORY_DEFAULT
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
          'com.microsoft.office.outlook/com.microsoft.office.outlook.ui.miit.MiitLauncherActivity',
        ],
      ]);
    },
  );
});

test('openAndroidApp throws when fallback component am start exits 0 with an Error line', async () => {
  await withFakeAdb(
    (args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        if (args.includes('-p')) {
          return 'Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] pkg=com.example.app }';
        }
        return [
          'Error type 3',
          'Error: Activity class {com.example.app/com.example.app.MainActivity} does not exist.',
        ].join('\n');
      }
      if (
        args[0] === 'shell' &&
        args[1] === 'cmd' &&
        args[2] === 'package' &&
        args[3] === 'resolve-activity'
      ) {
        return 'com.example.app/com.example.app.MainActivity';
      }
      return undefined;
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
        openAndroidApp(device, 'com.example.app', '.MissingActivity'),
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

test('openAndroidApp TV fallback carries the resolved LAUNCHER category into the component launch', async () => {
  // A Fire OS app that declares no LEANBACK_LAUNCHER activity resolves under LAUNCHER only; the
  // fallback launch must carry that category, not the target's LEANBACK_LAUNCHER.
  await withFakeAdb(
    (args) => {
      if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
        if (args.includes('-p')) {
          return [
            'Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LEANBACK_LAUNCHER] pkg=com.example.tvapp }',
            'Error: Activity not started, unable to resolve Intent { act=android.intent.action.MAIN cat=[android.intent.category.LEANBACK_LAUNCHER] flg=0x10000000 pkg=com.example.tvapp }',
          ].join('\n');
        }
        return 'Status: ok';
      }
      if (
        args[0] === 'shell' &&
        args[1] === 'cmd' &&
        args[2] === 'package' &&
        args[3] === 'resolve-activity'
      ) {
        if (args.includes('android.intent.category.LEANBACK_LAUNCHER')) {
          return { stdout: '', stderr: 'No activity found', exitCode: 1 };
        }
        return 'com.example.tvapp/com.example.tvapp.MainActivity';
      }
      return undefined;
    },
    async ({ calls, device }) => {
      await openAndroidApp(device, 'com.example.tvapp');
      assert.deepEqual(calls, [
        [
          'shell',
          'am',
          'start',
          '-W',
          '-a',
          'android.intent.action.MAIN',
          '-c',
          'android.intent.category.LEANBACK_LAUNCHER',
          '-p',
          'com.example.tvapp',
        ],
        // resolve-activity tries LEANBACK_LAUNCHER first on a TV target...
        [
          'shell',
          'cmd',
          'package',
          'resolve-activity',
          '--brief',
          '-a',
          'android.intent.action.MAIN',
          '-c',
          'android.intent.category.LEANBACK_LAUNCHER',
          'com.example.tvapp',
        ],
        // ...then LAUNCHER, which resolves the component.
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
          'com.example.tvapp',
        ],
        // The fallback launch uses the category the component resolved under.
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
          'com.example.tvapp/com.example.tvapp.MainActivity',
        ],
      ]);
    },
    { device: { ...ANDROID_EMULATOR, target: 'tv' } },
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

// In-process replacement for the old PATH-stub default adb script: any
// `am start` succeeds with the "Status: ok" marker (so the primary launch
// never falls back to resolve-activity), everything else is empty success.
function androidOpenFakeAdb(args: readonly string[]): FakeAdbResponse | undefined {
  if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') return 'Status: ok';
  return undefined;
}
