// --- Persistent snapshot-helper session transport ---------------------------------------
//
// These fake a live `snapshot-helper-session.ts` session the same way
// snapshot-helper-session.test.ts does (a spawned fake process plus a local TCP
// server standing in for the instrumentation's session socket), then drive
// gesture/viewport calls against it to pin the session transport contract.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, test, vi } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  assertDispatchDisclosureDriversMatchRows,
  DISPATCH_DISCLOSURE_TABLE_PATH,
  dispatchDisclosureRowsOwnedBy,
} from '@agent-device/test-kit';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import { captureAndroidSnapshotWithHelperSession } from '../snapshot-helper-session.ts';
import {
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
} from '../snapshot-helper-session-lifecycle.ts';
import {
  isAndroidSnapshotHelperRuntimeOccupiedError,
  getAndroidSnapshotHelperSessionDeviceKey,
} from '../snapshot-helper-retirement.ts';
import { lowerAndroidTouchPlan } from '../touch-plan-lowering.ts';
import {
  executeAndroidTouchHelperPlan,
  readAndroidTouchHelperViewportReading,
} from '../touch-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  trustedInstalledSnapshotHelperResult,
  currentInstallCheck,
} from './test-utils/android-snapshot-helper.ts';
import {
  ANDROID_TOUCH_HELPER_MANIFEST as manifest,
  androidTouchHelperResultRecord as resultRecord,
  currentVersionAdb,
  flingPlan,
  makeIsolatedDevice,
  outdatedVersionAdb,
} from './touch-helper.fixtures.ts';
import {
  createFakeTouchHelperSessionProvider,
  sessionHeaderResponse,
  snapshotSessionResponse,
  type TouchSessionCommandHandler,
} from './touch-helper-session.fixtures.ts';

vi.mock('../helper-package-install.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helper-package-install.ts')>();
  return {
    ...actual,
    resolveAndroidHelperArtifact: vi.fn(async () => ({
      apkPath: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.apkPath,
      manifest: {
        ...manifest,
        sha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
      },
    })),
  };
});

beforeEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

afterEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

test('touch helper does not run one-shot while the device still runs the helper', async () => {
  const device = makeIsolatedDevice();
  const provider = createFakeTouchHelperSessionProvider(() => 'malformed snapshot response', {
    runtimeRelease: 'occupied',
  });
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(device, provider);

  // A malformed response retires the session; the device then answers that the helper process is
  // still running, which is the only fact that may hold the next command.
  const failed = await captureAndroidSnapshotWithHelperSession(
    {
      adb: provider.exec,
      adbProvider: provider,
      deviceKey,
    },
    currentInstallCheck(),
  );
  assert.equal(failed, undefined);

  let oneShotCalled = false;
  await assert.rejects(
    withAndroidAdbProvider(
      {
        route: provider.route,
        exec: currentVersionAdb(async (args) => {
          if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'force-stop') {
            return { exitCode: 1, stdout: '', stderr: 'runtime still busy' };
          }
          if (args[0] === 'shell' && args[1] === 'pidof') {
            return { exitCode: 0, stdout: '4211\n', stderr: '' };
          }
          if (args.includes('instrument')) oneShotCalled = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    isAndroidSnapshotHelperRuntimeOccupiedError,
  );

  assert.equal(oneShotCalled, false);
});

test('a daemon-session viewport read starts the session so the gesture reuses it', async () => {
  const device = makeIsolatedDevice();
  let viewportCommands = 0;
  let gestureCommands = 0;
  const provider = createFakeTouchHelperSessionProvider((command, requestId) => {
    if (command.startsWith('viewport')) {
      viewportCommands += 1;
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
        x: '0',
        y: '0',
        width: '400',
        height: '800',
      });
    }
    if (command.startsWith('gesture')) {
      gestureCommands += 1;
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
        kind: 'swipe',
        injectedEvents: '6',
        elapsedMs: '9',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  const oneShotArgs: (readonly string[])[] = [];
  const result = await withAndroidAdbProvider(
    {
      ...provider,
      exec: currentVersionAdb(async (args) => {
        if (args.includes('instrument')) oneShotArgs.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    },
    { serial: device.id },
    async () => {
      const viewport = await readAndroidTouchHelperViewportReading(device, {
        helperSessionScope: 'daemon-session',
      });
      const gesture = await executeAndroidTouchHelperPlan(
        device,
        lowerAndroidTouchPlan(flingPlan()),
      );
      return { viewport, gesture };
    },
  );

  assert.deepEqual(result.viewport, { viewport: { x: 0, y: 0, width: 400, height: 800 } });
  assert.equal(result.gesture.helperTransport, 'persistent-session');
  assert.equal(viewportCommands, 1);
  assert.equal(gestureCommands, 1);
  assert.deepEqual(oneShotArgs, [], 'viewport and gesture share the session instrumentation');
});

test('a daemon-session viewport read fails at once while another tool holds UiAutomation', async () => {
  const device = makeIsolatedDevice();
  const provider = createFakeTouchHelperSessionProvider((_command, requestId) =>
    sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'false',
      errorType: 'com.callstack.agentdevice.snapshothelper.UiAutomationHeldException',
      message: 'Another client is connected to Android UiAutomation',
    }),
  );
  let oneShotCalled = false;
  let forceStopped = false;
  const held: AndroidAdbProvider = {
    ...provider,
    exec: currentVersionAdb(async (args, options) => {
      if (args.join(' ').includes('dumpsys accessibility')) {
        return { exitCode: 0, stdout: 'Ui Automation[eventTypes=TYPES_ALL_MASK]\n', stderr: '' };
      }
      if (args.includes('instrument')) oneShotCalled = true;
      if (args.includes('force-stop')) forceStopped = true;
      return await provider.exec(args, options);
    }),
  };

  await withAndroidAdbProvider(held, { serial: device.id }, async () => {
    await assert.rejects(
      readAndroidTouchHelperViewportReading(device, { helperSessionScope: 'daemon-session' }),
      /Another tool is using Android UiAutomation$/,
    );
    const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(device);
    assert.equal(await getLiveAndroidSnapshotHelperSession(deviceKey), undefined);
  });
  assert.equal(oneShotCalled, false);
  assert.equal(forceStopped, true, 'a refused helper takes about 10 s to quit');
});

test('a command-scoped viewport read stays one-shot and starts no session', async () => {
  const device = makeIsolatedDevice();
  let sessionCommands = 0;
  const provider = createFakeTouchHelperSessionProvider((_command, requestId) => {
    sessionCommands += 1;
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  let oneShotArgs: readonly string[] | undefined;
  const viewport = await withAndroidAdbProvider(
    {
      ...provider,
      exec: currentVersionAdb(async (args) => {
        oneShotArgs = args;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', x: '5', y: '6', width: '300', height: '400' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(viewport, { viewport: { x: 5, y: 6, width: 300, height: 400 } });
  assert.ok(oneShotArgs?.includes('viewport'));
  assert.equal(sessionCommands, 0);
});

async function startFakeTouchHelperSession(
  device: DeviceInfo,
  handleCommand: TouchSessionCommandHandler,
  // A session serves only the exact build a command selects: by default, the artifact the
  // mocked resolver hands to every touch command in this file.
  helperIdentity: {
    helperVersion?: string;
    helperVersionCode?: number;
    helperSha256?: string;
  } = {
    helperVersionCode: manifest.versionCode,
    helperSha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
  },
): Promise<{
  deviceKey: string;
  route: AndroidAdbProvider['route'];
  isSessionAlive: () => Promise<boolean>;
}> {
  const provider = createFakeTouchHelperSessionProvider((command, requestId) => {
    if (command.startsWith('snapshot')) return snapshotSessionResponse(requestId);
    return handleCommand(command, requestId);
  });
  // Later commands reach this session only on the route that started it.
  const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(device, provider);
  const capture = async () =>
    await captureAndroidSnapshotWithHelperSession(
      {
        adb: provider.exec,
        adbProvider: provider,
        deviceKey,
        ...helperIdentity,
      },
      currentInstallCheck(),
    );
  const output = await capture();
  assert.ok(output, 'expected the fake snapshot helper session to start');
  return {
    deviceKey,
    route: provider.route,
    // A live session serves another capture without restarting; a stopped one must spawn anew.
    isSessionAlive: async () => (await capture())?.metadata.sessionReused === true,
  };
}

test('gesture uses the persistent snapshot-helper session and does not stop it', async () => {
  const device = makeIsolatedDevice();
  let gestureCallCount = 0;
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('gesture')) {
      gestureCallCount += 1;
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
        kind: 'swipe',
        helperApiVersion: '1',
        injectedEvents: '6',
        elapsedMs: '9',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  const result = await withAndroidAdbProvider(
    {
      route: session.route,
      exec: currentVersionAdb(async (args) => {
        throw new Error(
          `unexpected instrumentation call while a session is active: ${args.join(' ')}`,
        );
      }),
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.equal(result.helperTransport, 'persistent-session');
  assert.equal(result.helperKind, 'swipe');
  assert.equal(result.injectedEvents, 6);
  assert.equal(result.elapsedMs, 9);
  assert.equal(gestureCallCount, 1);
  assert.equal(await session.isSessionAlive(), true);
});

test('an APK replacement stops the stale session and the gesture runs one-shot', async () => {
  const device = makeIsolatedDevice();
  let sessionGestureCallCount = 0;
  // The live session runs the older build the device still has installed.
  const olderBuild = { helperVersionCode: 1, helperSha256: 'a'.repeat(64) };
  const session = await startFakeTouchHelperSession(
    device,
    (command, requestId) => {
      if (command.startsWith('gesture')) {
        sessionGestureCallCount += 1;
        return sessionHeaderResponse({
          agentDeviceProtocol: 'android-snapshot-helper-v1',
          requestId,
          ok: 'true',
          kind: 'swipe',
          injectedEvents: '6',
          elapsedMs: '9',
        });
      }
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
      });
    },
    olderBuild,
  );

  let oneShotArgs: readonly string[] | undefined;
  const result = await withAndroidAdbProvider(
    {
      route: session.route,
      // The install probe reports an outdated helper, so prepareAndroidTouchHelper replaces the
      // APK. That replacement kills the instrumentation the live session socket belongs to; the
      // gesture must not be sent there and must run one-shot against the fresh binary instead.
      exec: outdatedVersionAdb(async (args) => {
        assert.ok(args.includes('instrument'), `unexpected adb call: ${args.join(' ')}`);
        oneShotArgs = args;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', kind: 'swipe', injectedEvents: '4', elapsedMs: '12' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.equal(result.installReason, 'outdated');
  assert.equal(result.helperTransport, 'instrumentation');
  assert.equal(result.helperKind, 'swipe');
  assert.ok(oneShotArgs?.includes('gesture'));
  assert.equal(sessionGestureCallCount, 0);
  assert.equal(await session.isSessionAlive(), false);
});

test('a provider artifact that mismatches the live session helper stops it and runs one-shot', async () => {
  const device = makeIsolatedDevice();
  let sessionGestureCallCount = 0;
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('gesture')) {
      sessionGestureCallCount += 1;
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
        kind: 'swipe',
        injectedEvents: '6',
        elapsedMs: '9',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  const providerArtifact = {
    ...ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    manifest: {
      ...ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest,
      packageName: 'com.example.provider.snapshothelper',
      instrumentationRunner: 'com.example.provider.snapshothelper/.SnapshotInstrumentation',
    },
  };

  let instrumentArgs: string[] | undefined;
  const result = await withAndroidAdbProvider(
    {
      route: session.route,
      // Artifact B is already current on the device, so no install happens: the session started
      // by artifact A must be invalidated by the helper-identity guard, not the install path.
      exec: async (args) => {
        const installedHelper = trustedInstalledSnapshotHelperResult(args, providerArtifact);
        if (installedHelper) return installedHelper;
        instrumentArgs = [...args];
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', kind: 'swipe', injectedEvents: '4', elapsedMs: '12' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      },
      snapshotHelperArtifact: providerArtifact,
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.equal(result.installReason, 'current');
  assert.equal(result.helperTransport, 'instrumentation');
  assert.equal(instrumentArgs?.at(-1), providerArtifact.manifest.instrumentationRunner);
  assert.equal(sessionGestureCallCount, 0);
  assert.equal(await session.isSessionAlive(), false);
});

test('a same-version artifact with a different sha stops the live session and runs one-shot', async () => {
  const device = makeIsolatedDevice();
  // Artifacts A and B share packageName/runner/version/versionCode and differ only in APK bytes
  // (sha256) — the supported same-version replacement. B owns the live session; a command that
  // selects A must not be served by B's binary.
  const artifactA = ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT;
  const shaB = 'b'.repeat(64);
  let sessionGestureCallCount = 0;
  const session = await startFakeTouchHelperSession(
    device,
    (command, requestId) => {
      if (command.startsWith('gesture')) {
        sessionGestureCallCount += 1;
        return sessionHeaderResponse({
          agentDeviceProtocol: 'android-snapshot-helper-v1',
          requestId,
          ok: 'true',
          kind: 'swipe',
          injectedEvents: '6',
          elapsedMs: '9',
        });
      }
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'true',
      });
    },
    {
      helperVersion: artifactA.manifest.version,
      helperVersionCode: artifactA.manifest.versionCode,
      helperSha256: shaB,
    },
  );

  let instrumentArgs: string[] | undefined;
  const result = await withAndroidAdbProvider(
    {
      route: session.route,
      // A is reported already current by versionCode, so no install occurs: only the sha in the
      // session helper identity can reveal that the live session runs B's binary.
      exec: async (args) => {
        const installedHelper = trustedInstalledSnapshotHelperResult(args, artifactA);
        if (installedHelper) return installedHelper;
        instrumentArgs = [...args];
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', kind: 'swipe', injectedEvents: '4', elapsedMs: '12' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      },
      snapshotHelperArtifact: artifactA,
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.equal(result.installReason, 'current');
  assert.equal(result.helperTransport, 'instrumentation');
  assert.equal(instrumentArgs?.at(-1), artifactA.manifest.instrumentationRunner);
  assert.equal(sessionGestureCallCount, 0);
  assert.equal(await session.isSessionAlive(), false);
});

test('a structured ok=false session gesture response throws but leaves the session alive', async () => {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('gesture')) {
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'false',
        errorType: 'java.lang.IllegalStateException',
        message: 'injectInputEvent returned false',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  await assert.rejects(
    withAndroidAdbProvider(
      {
        route: session.route,
        exec: currentVersionAdb(async (args) => {
          throw new Error(
            `unexpected instrumentation call while a session is active: ${args.join(' ')}`,
          );
        }),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'injectInputEvent returned false');
      return true;
    },
  );

  assert.equal(await session.isSessionAlive(), true);
});

test('a typed injection refusal fails with its reason and dispatch evidence, leaving the session alive', async () => {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('gesture')) {
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'false',
        errorType: 'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
        message: 'injectInputEvent returned false',
        injectedEvents: '2',
        refusedEvent: 'DOWN',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  await assert.rejects(
    withAndroidAdbProvider(
      {
        route: session.route,
        exec: currentVersionAdb(async (args) => {
          throw new Error(
            `unexpected instrumentation call while a session is active: ${args.join(' ')}`,
          );
        }),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.details?.reason, 'android-touch-injection-refused');
      assert.equal(
        error.details?.errorType,
        'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
      );
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.injectedEvents, 2);
      assert.equal(error.details?.refusedEvent, 'DOWN');
      assert.ok(error.details?.helper);
      assert.match(error.message, /DOWN/);
      return true;
    },
  );

  assert.equal(await session.isSessionAlive(), true);
});

test('a malformed session gesture response stops the session and does not fall back to one-shot', async () => {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('gesture')) return 'not a session response';
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  let instrumentCalled = false;
  await assert.rejects(
    withAndroidAdbProvider(
      {
        route: session.route,
        exec: currentVersionAdb(async () => {
          instrumentCalled = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.match(error.message, /wrong protocol/);
      return true;
    },
  );

  assert.equal(instrumentCalled, false);
  assert.equal(await session.isSessionAlive(), false);
});

test('viewport falls back to one-shot instrumentation after a session error', async () => {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('viewport')) return 'not a session response';
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  let oneShotArgs: readonly string[] | undefined;
  const viewportResult = await withAndroidAdbProvider(
    {
      route: session.route,
      exec: currentVersionAdb(async (args) => {
        oneShotArgs = args;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', x: '5', y: '6', width: '300', height: '400' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(viewportResult, { viewport: { x: 5, y: 6, width: 300, height: 400 } });
  assert.ok(oneShotArgs?.includes('viewport'));
  assert.equal(await session.isSessionAlive(), false);
});

test('a structured ok=false viewport response stops the session before the one-shot retry', async () => {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) => {
    if (command.startsWith('viewport')) {
      return sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'false',
        errorType: 'java.lang.IllegalStateException',
        message: 'Active application interaction viewport is unavailable',
      });
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });

  let oneShotArgs: readonly string[] | undefined;
  const viewportResult = await withAndroidAdbProvider(
    {
      route: session.route,
      exec: currentVersionAdb(async (args) => {
        // One instrumentation may own UiAutomation: the one-shot retry must only run once the
        // structurally-failed session has been stopped. It runs in the device's turn, so the probe
        // reads the registry instead of capturing.
        assert.equal(await getLiveAndroidSnapshotHelperSession(session.deviceKey), undefined);
        oneShotArgs = args;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', x: '5', y: '6', width: '300', height: '400' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(viewportResult, { viewport: { x: 5, y: 6, width: 300, height: 400 } });
  assert.ok(oneShotArgs?.includes('viewport'));
});

// contracts/fixtures/dispatch-disclosure.json, persistent-session gesture rows.

async function sessionGestureFailure(answerGesture: (requestId: string) => string): Promise<void> {
  const device = makeIsolatedDevice();
  const session = await startFakeTouchHelperSession(device, (command, requestId) =>
    command.startsWith('gesture')
      ? answerGesture(requestId)
      : sessionHeaderResponse({
          agentDeviceProtocol: 'android-snapshot-helper-v1',
          requestId,
          ok: 'true',
        }),
  );
  await withAndroidAdbProvider(
    {
      route: session.route,
      exec: currentVersionAdb(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );
}

const SESSION_DISPATCH_DRIVERS: Record<string, () => Promise<void>> = {
  'android-helper.gesture-session.reported-failure': () =>
    sessionGestureFailure((requestId) =>
      sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'false',
        errorType: 'java.lang.IllegalStateException',
        message: 'injectInputEvent returned false',
      }),
    ),
  'android-helper.gesture-session.injection-refused': () =>
    sessionGestureFailure((requestId) =>
      sessionHeaderResponse({
        agentDeviceProtocol: 'android-snapshot-helper-v1',
        requestId,
        ok: 'false',
        errorType: 'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
        message: 'injectInputEvent returned false',
        injectedEvents: '2',
        refusedEvent: 'DOWN',
      }),
    ),
  'android-helper.gesture-session.transport-failure': () =>
    sessionGestureFailure(() => 'not a session response'),
};

const SESSION_DISPATCH_ROWS = dispatchDisclosureRowsOwnedBy(
  import.meta.url,
  fs.readFileSync(DISPATCH_DISCLOSURE_TABLE_PATH, 'utf8'),
);

test('every persistent-session gesture dispatch-disclosure row has exactly one driver', () => {
  assertDispatchDisclosureDriversMatchRows(
    SESSION_DISPATCH_ROWS,
    Object.keys(SESSION_DISPATCH_DRIVERS),
  );
});

for (const row of SESSION_DISPATCH_ROWS) {
  test(`${row.id}: ${row.trigger} → dispatched ${row.dispatched}`, async () => {
    const drive = SESSION_DISPATCH_DRIVERS[row.id];
    assert.ok(drive, `no driver for ${row.id}`);
    await assert.rejects(drive(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, row.dispatched);
      return true;
    });
  });
}

test('input actions reuse the live automation socket without adb input calls', async () => {
  const { pressAndroid, backAndroid, pressAndroidEnter } = await import('../input-actions.ts');
  const device = makeIsolatedDevice();
  const inputs: unknown[] = [];
  const provider = createFakeTouchHelperSessionProvider((command, requestId) => {
    if (command.startsWith('snapshot')) return snapshotSessionResponse(requestId);
    if (command.startsWith('input')) {
      inputs.push(JSON.parse(Buffer.from(command.split(' ')[2]!, 'base64').toString('utf8')));
    }
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
    });
  });
  const adbCalls: (readonly string[])[] = [];
  await withAndroidAdbProvider(
    {
      ...provider,
      exec: currentVersionAdb(async (args) => {
        adbCalls.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    },
    { serial: device.id },
    async () => {
      await captureAndroidSnapshotWithHelperSession(
        {
          adb: provider.exec,
          adbProvider: provider,
          deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device),
          packageName: manifest.packageName,
          instrumentationRunner: manifest.instrumentationRunner,
          helperVersionCode: manifest.versionCode,
          helperSha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
        },
        currentInstallCheck(),
      );
      await pressAndroid(device, 12, 34);
      await backAndroid(device);
      await pressAndroidEnter(device);
    },
  );
  // Outside a request deadline, each command gets the host's input cap less its answer margin.
  assert.deepEqual(inputs, [
    { kind: 'tap', x: 12, y: 34, budgetMs: 40_000 },
    { kind: 'key', keyCode: 4, budgetMs: 40_000 },
    { kind: 'key', keyCode: 66, budgetMs: 40_000 },
  ]);
  assert.equal(
    adbCalls.some((args) => args.includes('input')),
    false,
  );
});

test('a failed helper input is not resent through adb', async () => {
  const { pressAndroid } = await import('../input-actions.ts');
  const device = makeIsolatedDevice();
  let inputCalls = 0;
  const provider = createFakeTouchHelperSessionProvider((command, requestId) => {
    if (command.startsWith('snapshot')) return snapshotSessionResponse(requestId);
    inputCalls++;
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'false',
      errorType: 'java.lang.IllegalStateException',
      message: 'Input dispatch failed',
    });
  });
  const adbCalls: (readonly string[])[] = [];
  await withAndroidAdbProvider(
    {
      ...provider,
      exec: currentVersionAdb(async (args) => {
        adbCalls.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      }),
    },
    { serial: device.id },
    async () => {
      await captureAndroidSnapshotWithHelperSession(
        {
          adb: provider.exec,
          adbProvider: provider,
          deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device),
          packageName: manifest.packageName,
          instrumentationRunner: manifest.instrumentationRunner,
          helperVersionCode: manifest.versionCode,
          helperSha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
        },
        currentInstallCheck(),
      );
      await assert.rejects(
        pressAndroid(device, 12, 34),
        (error: AppError) => error.details?.dispatched === 'unknown',
      );
    },
  );
  assert.equal(inputCalls, 1);
  assert.equal(
    adbCalls.some((args) => args.includes('input')),
    false,
  );
});

test('fresh helper focus answers app guards while system windows retain ANR diagnostics', async () => {
  const { createAndroidObservationAdapter } = await import('../observation.ts');
  const device = makeIsolatedDevice();
  let systemWindow = false;
  const provider = createFakeTouchHelperSessionProvider((command, requestId) => {
    if (command.startsWith('snapshot')) return snapshotSessionResponse(requestId);
    return sessionHeaderResponse({
      agentDeviceProtocol: 'android-snapshot-helper-v1',
      requestId,
      ok: 'true',
      focusedPackage: systemWindow ? 'android' : 'com.example.app',
      windowType: systemWindow ? '3' : '1',
    });
  });
  const runAdb = vi.fn(async (_device: unknown, args: readonly string[]) => ({
    exitCode: 0,
    stderr: '',
    stdout: args.includes('processes')
      ? '  *APP* UID 10146 ProcessRecord{9b0c5a1 4563:com.example.app/u0a146}\n    packageList={com.example.app}'
      : 'mCurrentFocus=Window{1 u0 Application Not Responding: com.example.app}',
  }));
  const observer = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: async () => [],
    openApp: async () => {},
  });
  await withAndroidAdbProvider(
    { ...provider, exec: currentVersionAdb(async () => ({ exitCode: 0, stdout: '', stderr: '' })) },
    { serial: device.id },
    async () => {
      await captureAndroidSnapshotWithHelperSession(
        {
          adb: provider.exec,
          adbProvider: provider,
          deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device),
          packageName: manifest.packageName,
          instrumentationRunner: manifest.instrumentationRunner,
          helperVersionCode: manifest.versionCode,
          helperSha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
        },
        currentInstallCheck(),
      );
      assert.deepEqual(await observer.readBlockingDialog(device), {
        status: 'clear',
        focusedPackage: 'com.example.app',
      });
      assert.equal(
        await observer.readAppFocus(device, 'com.example.app', { requireNoBlockingDialog: true }),
        true,
      );
      assert.equal(runAdb.mock.calls.length, 0);
      systemWindow = true;
      const blocked = await observer.readBlockingDialog(device);
      assert.equal(blocked.status, 'dialog');
      if (blocked.status === 'dialog') assert.equal(blocked.focus.package, 'com.example.app');
      assert.equal(runAdb.mock.calls.length, 2);
    },
  );
});
