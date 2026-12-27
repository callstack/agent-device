import { bindTestCommandHost } from '@agent-device/test-kit';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import {
  AppError,
  createRequestCanceledError,
  createRequestDeadlineError,
} from '@agent-device/kernel/errors';
import { withAndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import {
  applyRuntimeHintValues,
  clearRuntimeHintValues,
} from '../platform-runtime-runtime-hints.ts';
import { resolveRuntimeTransportHints } from '@agent-device/host-kit/runtime-transport-hints';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  defaultPrefsPath,
  LEGACY_PREFS_PATH,
  withMockedAdb,
  withMockedXcrun,
} from './platform-runtime-runtime-hints.fixtures.ts';

function assertInvalidArgsAppError(error: unknown, message: string): boolean {
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'INVALID_ARGS');
  assert.equal(error.message, message);
  return true;
}

test('resolveRuntimeTransportHints derives host, port, and scheme from bundle URL', () => {
  assert.deepEqual(
    resolveRuntimeTransportHints({
      platform: 'android',
      bundleUrl: 'https://10.0.0.10:8082/index.bundle?platform=android',
    }),
    {
      host: '10.0.0.10',
      port: 8082,
      scheme: 'https',
    },
  );
});

test('applyRuntimeHintValues writes debug_http_host to the RN default-preferences file React Native actually reads', async () => {
  await withMockedAdb(async ({ device, argsLogPath, seedPrefsFile, readWrittenPrefsFile }) => {
    const packageName = 'com.example.demo';
    await seedPrefsFile(
      defaultPrefsPath(packageName),
      [
        '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>',
        '<map>',
        '  <string name="keep_default">default-value</string>',
        '</map>',
        '',
      ].join('\n'),
    );

    await applyRuntimeHintValues({
      device,
      appId: packageName,
      values: {
        bundleUrl: 'https://10.0.0.10:8082/index.bundle?platform=android',
      },
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8');
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo cat shared_prefs\/com\.example\.demo_preferences\.xml/,
    );
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo tee shared_prefs\/com\.example\.demo_preferences\.xml/,
    );

    const defaultPayload = await readWrittenPrefsFile(defaultPrefsPath(packageName));
    assert.ok(defaultPayload, 'expected a write to the default RN preferences file');
    assert.match(defaultPayload ?? '', /<string name="keep_default">default-value<\/string>/);
    assert.match(
      defaultPayload ?? '',
      /<string name="debug_http_host">10\.0\.0\.10:8082<\/string>/,
    );
    assert.match(defaultPayload ?? '', /<boolean name="dev_server_https" value="true" \/>/);
  });
});

test('applyRuntimeHintValues also writes the legacy ReactNativeDevPrefs.xml path for back-compat', async () => {
  await withMockedAdb(async ({ device, argsLogPath, seedPrefsFile, readWrittenPrefsFile }) => {
    const packageName = 'com.example.demo';
    await seedPrefsFile(
      LEGACY_PREFS_PATH,
      [
        '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>',
        '<map>',
        '  <string name="keep_legacy">legacy-value</string>',
        '</map>',
        '',
      ].join('\n'),
    );

    await applyRuntimeHintValues({
      device,
      appId: packageName,
      values: {
        bundleUrl: 'https://10.0.0.10:8082/index.bundle?platform=android',
      },
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8');
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo cat shared_prefs\/com\.example\.demo_preferences\.xml/,
    );
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo cat shared_prefs\/ReactNativeDevPrefs\.xml/,
    );
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo tee shared_prefs\/com\.example\.demo_preferences\.xml/,
    );
    assert.match(
      loggedArgs,
      /shell run-as com\.example\.demo tee shared_prefs\/ReactNativeDevPrefs\.xml/,
    );

    const legacyPayload = await readWrittenPrefsFile(LEGACY_PREFS_PATH);
    assert.ok(legacyPayload, 'expected a write to the legacy ReactNativeDevPrefs.xml file');
    assert.match(legacyPayload ?? '', /<string name="keep_legacy">legacy-value<\/string>/);
    assert.match(legacyPayload ?? '', /<string name="debug_http_host">10\.0\.0\.10:8082<\/string>/);
    assert.match(legacyPayload ?? '', /<boolean name="dev_server_https" value="true" \/>/);
  });
});

test('Android runtime hint application writes the supplied emulator loopback host', async () => {
  await withMockedAdb(async ({ device, readWrittenPrefsFile }) => {
    const packageName = 'com.example.demo';
    await applyRuntimeHintValues({
      device,
      appId: packageName,
      values: { metroHost: '10.0.2.2', metroPort: '8084' },
    });

    const defaultPayload = await readWrittenPrefsFile(defaultPrefsPath(packageName));
    assert.ok(defaultPayload, 'expected a write to the default RN preferences file');
    assert.match(defaultPayload ?? '', /<string name="debug_http_host">10\.0\.2\.2:8084<\/string>/);
  });
});

test('Android runtime hints escape XML text and quoted attribute delimiters', async () => {
  await withMockedAdb(async ({ device, readWrittenPrefsFile }) => {
    const packageName = 'com.example.demo';
    await applyRuntimeHintValues({
      device,
      appId: packageName,
      values: {
        metroHost: `host&<>"'`,
        metroPort: '8084',
      },
    });

    const payload = await readWrittenPrefsFile(defaultPrefsPath(packageName));
    assert.ok(payload, 'expected a write to the default RN preferences file');
    assert.match(
      payload ?? '',
      /<string name="debug_http_host">host&amp;&lt;&gt;&quot;&apos;:8084<\/string>/,
    );
  });
});

test('a port-only Android runtime hint writes nothing without a host', async () => {
  await withMockedAdb(async ({ device, argsLogPath, readWrittenPrefsFile }) => {
    const physicalDevice: DeviceInfo = { ...device, id: 'R5CN30', kind: 'device' };
    await applyRuntimeHintValues({
      device: physicalDevice,
      appId: 'com.example.demo',
      values: { metroPort: '8084' },
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8').catch(() => '');
    assert.doesNotMatch(loggedArgs, /tee/);
    assert.equal(await readWrittenPrefsFile(defaultPrefsPath('com.example.demo')), undefined);
  });
});

test('iOS runtime hint application writes the supplied simulator loopback host', async () => {
  await withMockedXcrun(async ({ device, argsLogPath }) => {
    await applyRuntimeHintValues({
      device,
      appId: 'com.example.demo',
      values: { metroHost: '127.0.0.1', metroPort: '8084' },
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8');
    assert.match(
      loggedArgs,
      /simctl spawn sim-1 defaults write com\.example\.demo RCT_jsLocation -string 127\.0\.0\.1:8084/,
    );
  });
});

test('applyRuntimeHintValues rejects Android app binary paths before run-as', async () => {
  await withMockedAdb(async ({ device, argsLogPath }) => {
    await assert.rejects(
      applyRuntimeHintValues({
        device,
        appId: '/tmp/app-debug.apk',
        values: {
          metroHost: '10.0.0.10',
          metroPort: '8081',
        },
      }),
      (error: unknown) =>
        assertInvalidArgsAppError(
          error,
          'Android runtime hints require an installed package name, not "/tmp/app-debug.apk". Install or reinstall the app first, then relaunch by package.',
        ),
    );

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8').catch(() => '');
    assert.equal(loggedArgs, '');
  });
});

test('applyRuntimeHintValues rejects bare Android app binary filenames before run-as', async () => {
  await withMockedAdb(async ({ device, argsLogPath }) => {
    await assert.rejects(
      applyRuntimeHintValues({
        device,
        appId: 'app-debug.apk',
        values: {
          metroHost: '10.0.0.10',
          metroPort: '8081',
        },
      }),
      (error: unknown) =>
        assertInvalidArgsAppError(
          error,
          'Android runtime hints require an installed package name, not "app-debug.apk". Install or reinstall the app first, then relaunch by package.',
        ),
    );

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8').catch(() => '');
    assert.equal(loggedArgs, '');
  });
});

for (const denial of ['package not debuggable', 'package not an application']) {
  test(`applyRuntimeHintValues types the run-as denial "${denial}"`, async () => {
    await withMockedAdb(async ({ device }) => {
      process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE = '1';
      process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR = `run-as: ${denial}: com.example.demo`;
      try {
        await assert.rejects(
          applyRuntimeHintValues({
            device,
            appId: 'com.example.demo',
            values: {
              metroHost: '10.0.0.10',
              metroPort: '8081',
            },
          }),
          (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(
              error.message,
              'Failed to access Android app sandbox for com.example.demo',
            );
            assert.equal(
              error.details?.hint,
              'React Native runtime hints require adb run-as access to the app sandbox. Verify the app is debuggable and the selected package/device are correct.',
            );
            assert.equal(error.details?.reason, 'android-run-as-denied');
            assert.equal(error.details?.phase, 'probe-runtime-hints');
            assert.equal(error.details?.exitCode, 1);
            assert.ok(String(error.details?.stderr).includes(denial));
            return true;
          },
        );
      } finally {
        delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE;
        delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR;
      }
    });
  });
}

test('applyRuntimeHintValues refuses with a typed reason when run-as cannot drop privileges', async () => {
  await withMockedAdb(async ({ device }) => {
    const stderr = 'run-as: setegid(AID_PACKAGE_INFO) failed: Operation not permitted';
    process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE = '1';
    process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR = stderr;
    try {
      await assert.rejects(
        applyRuntimeHintValues({
          device,
          appId: 'com.example.demo',
          values: { metroHost: 'localhost', metroPort: '8097' },
        }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'UNSUPPORTED_OPERATION');
          assert.equal(error.details?.reason, 'android_run_as_unavailable');
          assert.match(String(error.details?.hint), /--metro-port 8081/);
          assert.equal(error.details?.stderr, stderr);
          return true;
        },
      );
    } finally {
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE;
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR;
    }
  });
});

test('applyRuntimeHintValues keeps the adb classification hint when the probe fails without run-as denial output', async () => {
  await withMockedAdb(async ({ device }) => {
    process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE = '1';
    process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR = 'error: device not found';
    try {
      await assert.rejects(
        applyRuntimeHintValues({
          device,
          appId: 'com.example.demo',
          values: {
            metroHost: '10.0.0.10',
            metroPort: '8081',
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.message, 'Failed to probe Android app sandbox for com.example.demo');
          assert.equal(
            error.details?.hint,
            'The device disconnected or is restarting — verify it is listed in adb devices, then retry.',
          );
          assert.equal(error.details?.reason, 'android-runtime-hints-probe-failed');
          assert.equal(error.details?.phase, 'probe-runtime-hints');
          assert.equal(error.details?.adbFailure, 'device_not_found');
          assert.equal(error.details?.exitCode, 1);
          assert.match(String(error.details?.stderr), /device not found/);
          return true;
        },
      );
    } finally {
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_EXIT_CODE;
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_ID_STDERR;
    }
  });
});

const createProviderLeaseError = () =>
  new AppError('UNKNOWN', 'The device lease ended', {
    reason: 'lease_lost',
    hint: 'Allocate the device again.',
  });

for (const [step, name, createError] of [
  ['id', 'probe cancellation', createRequestCanceledError],
  ['id', 'probe deadline', createRequestDeadlineError],
  ['mkdir', 'write cancellation', createRequestCanceledError],
  ['mkdir', 'write deadline', createRequestDeadlineError],
  ['id', 'probe provider refusal', createProviderLeaseError],
  ['mkdir', 'write provider refusal', createProviderLeaseError],
] as const) {
  test(`applyRuntimeHintValues passes a ${name} through unchanged`, async () => {
    const thrown = createError();
    const device: DeviceInfo = {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      target: 'mobile',
      booted: true,
    };
    await withAndroidAdbProvider(
      {
        exec: async (args: readonly string[]) => {
          if (args.join(' ').includes(`run-as com.example.demo ${step}`)) throw thrown;
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      },
      { serial: device.id },
      async () => {
        await assert.rejects(
          applyRuntimeHintValues({
            device,
            appId: 'com.example.demo',
            values: { metroHost: '10.0.0.10', metroPort: '8081' },
          }),
          (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.code, thrown.code);
            assert.equal(error.message, thrown.message);
            assert.equal(error.details?.reason, thrown.details?.reason);
            assert.equal(error.details?.hint, thrown.details?.hint);
            assert.equal(error.details?.phase, undefined);
            return true;
          },
        );
      },
    );
  });
}

for (const [name, step, partialStdout] of [
  ['probe command timeout without output', 'id', ''],
  [
    'probe command timeout with partial run-as denial output',
    'id',
    'run-as: package not debuggable: com.example.demo',
  ],
  ['preference read timeout', 'cat', ''],
] as const) {
  test(`applyRuntimeHintValues keeps a ${name}`, async () => {
    const device: DeviceInfo = {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
      target: 'mobile',
      booted: true,
    };
    await withAndroidAdbProvider(
      {
        exec: async (args: readonly string[]) => {
          if (!args.join(' ').includes(`run-as com.example.demo ${step}`)) {
            return { stdout: '', stderr: '', exitCode: 1 };
          }
          // The exec layer's timeout error: the killed process's output is partial.
          throw new AppError('COMMAND_FAILED', 'adb timed out after 30000ms', {
            cmd: 'adb',
            args: [...args],
            stdout: partialStdout,
            stderr: '',
            exitCode: -1,
            timeoutMs: 30000,
          });
        },
      },
      { serial: device.id },
      async () => {
        await assert.rejects(
          applyRuntimeHintValues({
            device,
            appId: 'com.example.demo',
            values: { metroHost: '10.0.0.10', metroPort: '8081' },
          }),
          (error: unknown) => {
            assert.ok(error instanceof AppError);
            assert.equal(error.message, 'adb timed out after 30000ms');
            assert.match(String(error.details?.hint), /adb timed out/);
            assert.equal(error.details?.reason, 'android-runtime-hints-probe-failed');
            assert.equal(error.details?.phase, 'probe-runtime-hints');
            assert.equal(error.details?.adbFailure, 'timeout');
            assert.equal(error.details?.timeoutMs, 30000);
            return true;
          },
        );
      },
    );
  });
}

test.each(['cat', 'id'])(
  'a host spawn failure of run-as %s keeps its message and cause',
  async (step) => {
    const cause = Object.assign(new Error('spawn adb EACCES'), { code: 'EACCES' });
    const thrown = new AppError('COMMAND_FAILED', 'Failed to run adb', { cmd: 'adb' }, cause);
    const device: DeviceInfo = {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator',
    };
    const exec = async (args: readonly string[]) => {
      if (args.join(' ').includes(`run-as com.example.demo ${step}`)) throw thrown;
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const failure = await withAndroidAdbProvider({ exec }, { serial: device.id }, () =>
      applyRuntimeHintValues({
        device,
        appId: 'com.example.demo',
        values: { metroHost: 'localhost', metroPort: '8081' },
      }),
    ).catch((error: unknown) => error);
    assert.ok(failure instanceof AppError);
    assert.equal(failure.message, 'Failed to run adb');
    assert.equal(failure.cause, cause);
    assert.equal(failure.details?.cmd, 'adb');
    assert.equal(failure.details?.reason, 'android-runtime-hints-probe-failed');
    assert.equal(failure.details?.phase, 'probe-runtime-hints');
  },
);

test('applyRuntimeHintValues preserves write failures after a successful run-as probe', async () => {
  await withMockedAdb(async ({ device }) => {
    process.env.AGENT_DEVICE_TEST_RUN_AS_WRITE_EXIT_CODE = '1';
    process.env.AGENT_DEVICE_TEST_RUN_AS_WRITE_STDERR =
      "sh: can't create shared_prefs/com.example.demo_preferences.xml: Permission denied";
    try {
      await assert.rejects(
        applyRuntimeHintValues({
          device,
          appId: 'com.example.demo',
          values: {
            metroHost: '10.0.0.10',
            metroPort: '8081',
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.message, 'Failed to write Android runtime hints for com.example.demo');
          assert.equal(
            error.details?.hint,
            'adb run-as succeeded, but writing React Native dev-server preferences failed. Inspect stderr/details for the failing shell command.',
          );
          assert.equal(error.details?.reason, 'android-runtime-hints-write-failed');
          assert.equal(error.details?.phase, 'write-runtime-hints');
          assert.equal(error.details?.exitCode, 1);
          assert.match(String(error.details?.stderr), /permission denied/i);
          return true;
        },
      );
    } finally {
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_WRITE_EXIT_CODE;
      delete process.env.AGENT_DEVICE_TEST_RUN_AS_WRITE_STDERR;
    }
  });
});

test('clearRuntimeHintValues removes managed Android runtime prefs from both files but preserves unrelated entries', async () => {
  await withMockedAdb(async ({ device, seedPrefsFile, readWrittenPrefsFile }) => {
    const packageName = 'com.example.demo';
    const seeded = (keepKey: string, keepValue: string): string =>
      [
        '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>',
        '<map>',
        `  <string name="${keepKey}">${keepValue}</string>`,
        '  <string name="debug_http_host">10.0.0.10:8081</string>',
        '  <boolean name="dev_server_https" value="true" />',
        '</map>',
        '',
      ].join('\n');
    await seedPrefsFile(defaultPrefsPath(packageName), seeded('keep_default', 'default-value'));
    await seedPrefsFile(LEGACY_PREFS_PATH, seeded('keep_legacy', 'legacy-value'));

    await clearRuntimeHintValues({
      device,
      appId: packageName,
    });

    const defaultPayload = await readWrittenPrefsFile(defaultPrefsPath(packageName));
    assert.ok(defaultPayload, 'expected the default RN preferences file to be rewritten');
    assert.match(defaultPayload ?? '', /<string name="keep_default">default-value<\/string>/);
    assert.doesNotMatch(defaultPayload ?? '', /debug_http_host/);
    assert.doesNotMatch(defaultPayload ?? '', /dev_server_https/);

    const legacyPayload = await readWrittenPrefsFile(LEGACY_PREFS_PATH);
    assert.ok(legacyPayload, 'expected the legacy ReactNativeDevPrefs.xml file to be rewritten');
    assert.match(legacyPayload ?? '', /<string name="keep_legacy">legacy-value<\/string>/);
    assert.doesNotMatch(legacyPayload ?? '', /debug_http_host/);
    assert.doesNotMatch(legacyPayload ?? '', /dev_server_https/);
  });
});

test('applyRuntimeHintValues writes iOS simulator React Native defaults', async () => {
  await withMockedXcrun(async ({ device, argsLogPath }) => {
    await applyRuntimeHintValues({
      device,
      appId: 'com.example.demo',
      values: {
        metroHost: '127.0.0.1',
        metroPort: '8081',
      },
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8');
    assert.match(
      loggedArgs,
      /simctl spawn sim-1 defaults write com\.example\.demo RCT_jsLocation -string 127\.0\.0\.1:8081/,
    );
    assert.match(
      loggedArgs,
      /simctl spawn sim-1 defaults write com\.example\.demo RCT_packager_scheme -string http/,
    );
  });
});

test('clearRuntimeHintValues deletes iOS simulator React Native defaults', async () => {
  await withMockedXcrun(async ({ device, argsLogPath }) => {
    await clearRuntimeHintValues({
      device,
      appId: 'com.example.demo',
    });

    const loggedArgs = await fs.readFile(argsLogPath, 'utf8');
    assert.match(
      loggedArgs,
      /simctl spawn sim-1 defaults delete com\.example\.demo RCT_jsLocation/,
    );
    assert.match(
      loggedArgs,
      /simctl spawn sim-1 defaults delete com\.example\.demo RCT_packager_scheme/,
    );
  });
});

bindTestCommandHost();
