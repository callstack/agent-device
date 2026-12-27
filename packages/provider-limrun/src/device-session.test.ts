import { stubLimrunRuntimeDependencies } from './runtime-dependencies.fixtures.ts';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { testIosRunner } from './ios-runner.fixtures.ts';
import type {
  LimrunAdbExecutor,
  LimrunAdbProvider,
  LimrunFileDownload,
  LimrunRuntimeDependencies,
} from './runtime-dependencies.ts';
import type { LimrunAndroidSession } from './android.ts';
import { createLimrunDeviceSession, type LimrunIosCommandExecution } from './device-session.ts';
import type { LimrunIosSession } from './ios.ts';

const IOS_APPS = [
  { bundleId: 'com.apple.Preferences', name: 'Settings', installType: 'System' },
  { bundleId: 'com.example.ios', name: 'Example', installType: 'User' },
];

const downloadFile = vi.fn(async (_options: LimrunFileDownload) => undefined);

const baseDependencies = stubLimrunRuntimeDependencies();
const TEST_DEPENDENCIES = {
  ...baseDependencies,
  android: {
    ...baseDependencies.android,
    listApps: async () => [{ id: 'com.example.android', name: 'Example' }],
    getForegroundApp: async () => ({ appId: 'com.example.android', activity: '.MainActivity' }),
    getKeyboardState: async () => ({ visible: false, inputOwner: 'unknown' as const }),
    dismissKeyboard: async () => ({
      visible: false,
      inputOwner: 'unknown' as const,
      attempts: 0,
      wasVisible: false,
      dismissed: false,
    }),
    readLogs: async () => 'log line android-instance-token\n',
  },
  host: { ...baseDependencies.host, runAdb: async () => adbResult(''), downloadFile },
} satisfies LimrunRuntimeDependencies;

test('iOS device session exposes reusable capabilities without its raw client', async () => {
  const pressKey = vi.fn(async () => undefined);
  const readLogs = vi.fn(async () => 'line one\nline two\n');
  const startRecordingSession = vi.fn(async () => 'recording-id');
  const stopRecordingSession = vi.fn(async () => 'https://ios.example/recording');
  const simctlWait = vi.fn(async () => ({ code: 0, stdout: 'ok', stderr: '' }));
  const simctl = vi.fn(() => commandExecution(simctlWait));
  const session = createLimrunDeviceSession(
    iosSession({
      deviceInfo: { screenWidth: 402, screenHeight: 874 },
      listApps: vi.fn(async () => IOS_APPS),
      pressKey,
      appLogTail: readLogs,
      startRecordingSession,
      stopRecordingSession,
      simctl,
    }),
  );

  assert.equal(session.platform, 'ios');
  if (session.platform !== 'ios') throw new Error('Expected an iOS device session');

  assert.deepEqual(await session.listApps(), [
    { id: 'com.example.ios', name: 'Example', installType: 'User' },
  ]);
  assert.deepEqual(await session.listApps('all'), [
    { id: 'com.apple.Preferences', name: 'Settings', installType: 'System' },
    { id: 'com.example.ios', name: 'Example', installType: 'User' },
  ]);
  assert.equal('getForegroundApp' in session, false);
  assert.deepEqual(session.viewport, { width: 402, height: 874 });
  await session.pressKey('enter', ['command']);
  assert.equal(await session.readLogs('com.example.ios', 200), 'line one\nline two\n');
  await session.startRecording({ recordingId: 'recording-id', quality: 8 });
  assert.deepEqual(await session.stopRecording('recording-id'), {
    downloadUrl: 'https://ios.example/recording',
  });
  await session.downloadRecording({
    downloadUrl: 'https://ios.example/recording',
    outPath: '/tmp/ios-recording.mp4',
  });
  assert.deepEqual(await session.runSimctl(['listapps', 'booted']).wait(), {
    code: 0,
    stdout: 'ok',
    stderr: '',
  });

  assert.deepEqual(pressKey.mock.calls[0], ['enter', ['command']]);
  assert.deepEqual(readLogs.mock.calls[0], ['com.example.ios', 200]);
  assert.deepEqual(startRecordingSession.mock.calls[0], [
    { recordingId: 'recording-id', quality: 8 },
  ]);
  assert.deepEqual(stopRecordingSession.mock.calls[0], ['recording-id']);
  assert.deepEqual(downloadFile.mock.calls.at(-1), [
    {
      url: 'https://ios.example/recording',
      instance: { apiUrl: 'https://ios.example', token: 'ios-instance-token' },
      destinationPath: '/tmp/ios-recording.mp4',
      timeoutMs: 60_000,
    },
  ]);
  assert.deepEqual(simctl.mock.calls[0], [['listapps', 'booted']]);
  assert.equal('client' in session, false);
});

test.each([
  ['attached', { recordingId: 'rec', quality: 5, persist: { ttlSeconds: 172_800 } }],
  ['created', { recordingId: 'rec', quality: 5 }],
] as const)(
  'a %s instance starts recordings with the matching persistence',
  async (ownership, expected) => {
    const startRecordingSession = vi.fn(async () => 'rec');
    const session = createLimrunDeviceSession({
      ...iosSession({ deviceInfo: { screenWidth: 1, screenHeight: 1 }, startRecordingSession }),
      ownership,
    });

    await session.startRecording({ recordingId: 'rec', quality: 5 });

    assert.deepEqual(startRecordingSession.mock.calls[0], [expected]);
  },
);

test('iOS remote install bypasses stale digest caching and waits for app inventory', async () => {
  const staleApps = IOS_APPS.slice(0, 1);
  const installedApps = [...staleApps, IOS_APPS[1]];
  const listApps = vi
    .fn(async () => installedApps)
    .mockResolvedValueOnce(staleApps)
    .mockResolvedValueOnce(staleApps);
  const installApp = vi.fn(async () => ({ bundleId: 'com.example.ios' }));
  const session = createLimrunDeviceSession(
    iosSession({
      deviceInfo: { screenWidth: 402, screenHeight: 874 },
      listApps,
      installApp,
    }),
  );

  assert.equal(session.platform, 'ios');
  assert.deepEqual(
    await session.installRemoteApp('https://assets.example/example.zip', {
      md5: 'example-md5',
      relaunch: true,
      appIdentifierHint: 'com.example.ios',
    }),
    { appId: 'com.example.ios' },
  );
  assert.equal(listApps.mock.calls.length, 3);
  assert.deepEqual(installApp.mock.calls[0], [
    'https://assets.example/example.zip',
    { launchMode: 'RelaunchIfRunning' },
  ]);
});

test('Android device session exposes semantic ADB capabilities without its raw client', async () => {
  const adb = vi.fn(async () => adbResult('')) as LimrunAdbExecutor;
  const removeReverse = vi.fn(async () => undefined);
  const provider: LimrunAdbProvider = {
    exec: adb,
    route: { androidAdbRoute: true },
    reverse: {
      ensure: vi.fn(async () => undefined),
      remove: removeReverse,
      removeAllOwned: vi.fn(async () => undefined),
    },
  };
  const pressKey = vi.fn(async () => undefined);
  const startRecordingSession = vi.fn(async () => 'recording-id');
  const stopRecordingSession = vi.fn(async () => 'https://android.example/recording');
  const sendAsset = vi.fn(async () => undefined);
  const session = createLimrunDeviceSession(
    androidSession(provider, { pressKey, startRecordingSession, stopRecordingSession, sendAsset }),
  );

  assert.equal(session.platform, 'android');
  if (session.platform !== 'android') throw new Error('Expected an Android device session');

  assert.deepEqual(await session.listApps(), [{ id: 'com.example.android', name: 'Example' }]);
  assert.deepEqual(await session.getForegroundApp(), {
    appId: 'com.example.android',
    activity: '.MainActivity',
  });
  assert.equal((await session.getKeyboardState()).visible, false);
  assert.equal((await session.dismissKeyboard()).dismissed, false);
  assert.equal(await session.readLogs(20), 'log line [REDACTED]\n');
  assert.equal(await session.installRemoteApp('https://assets.example/android.apk'), undefined);
  await session.pressKey('KEYCODE_ENTER', ['shift']);
  await session.startRecording({ recordingId: 'recording-id', quality: 7 });
  assert.deepEqual(await session.stopRecording('recording-id'), {
    downloadUrl: 'https://android.example/recording',
  });
  await session.downloadRecording({
    downloadUrl: 'https://android.example/recording',
    outPath: '/tmp/android-recording.mp4',
  });
  await session.adb.reverse?.remove('tcp:8081');

  assert.deepEqual(sendAsset.mock.calls[0], ['https://assets.example/android.apk']);
  assert.deepEqual(pressKey.mock.calls[0], ['KEYCODE_ENTER', ['shift']]);
  assert.deepEqual(startRecordingSession.mock.calls[0], [
    { recordingId: 'recording-id', quality: 7 },
  ]);
  assert.deepEqual(stopRecordingSession.mock.calls[0], ['recording-id']);
  assert.deepEqual(downloadFile.mock.calls.at(-1), [
    {
      url: 'https://android.example/recording',
      instance: { apiUrl: 'https://android.example', token: 'android-instance-token' },
      destinationPath: '/tmp/android-recording.mp4',
      timeoutMs: 60_000,
    },
  ]);
  assert.deepEqual(removeReverse.mock.calls[0], ['tcp:8081']);
  assert.equal(session.adb, provider);
  assert.equal('client' in session, false);
});

function iosSession(client: Record<string, unknown>): LimrunIosSession {
  return {
    platform: 'ios',
    runner: testIosRunner,
    lease: lease('ios-instance'),
    instanceId: 'ios-instance',
    device: device('ios'),
    client,
    apiUrl: 'https://ios.example',
    token: 'ios-instance-token',
    dependencies: TEST_DEPENDENCIES,
  } as unknown as LimrunIosSession;
}

function androidSession(
  adbProvider: LimrunAdbProvider,
  client: Record<string, unknown>,
): LimrunAndroidSession {
  return {
    platform: 'android',
    lease: lease('android-instance'),
    instanceId: 'android-instance',
    device: device('android'),
    client,
    adbProvider,
    apiUrl: 'https://android.example',
    token: 'android-instance-token',
    dependencies: TEST_DEPENDENCIES,
  } as unknown as LimrunAndroidSession;
}

function lease(backend: 'ios-instance' | 'android-instance'): DeviceLease {
  return {
    leaseId: `lease-${backend}`,
    tenantId: 'team-a',
    runId: 'run-a',
    backend,
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  };
}

function device(platform: 'ios' | 'android'): DeviceInfo {
  return {
    platform: platform === 'ios' ? 'apple' : 'android',
    ...(platform === 'ios' ? { appleOs: 'ios' as const } : {}),
    id: `limrun:${platform}:lease`,
    name: `Limrun ${platform}`,
    kind: platform === 'ios' ? 'simulator' : 'emulator',
    target: 'mobile',
    booted: true,
  };
}

function commandExecution(
  wait: () => Promise<{ code: number; stdout: string; stderr: string }>,
): LimrunIosCommandExecution {
  const execution = {
    on: () => execution,
    off: () => execution,
    wait,
    stop: vi.fn(),
  };
  return execution;
}

function adbResult(stdout: string) {
  return { stdout, stderr: '', exitCode: 0, stdoutBuffer: undefined };
}

test('iOS install verification errors redact the SDK identifier and inventory', async () => {
  const rawSession = iosSession({
    deviceInfo: { screenWidth: 402, screenHeight: 874 },
    listApps: async () => [
      { bundleId: 'com.example.echo.ios-instance-token', name: 'Existing', installType: 'User' },
    ],
    installApp: async () => ({ bundleId: 'ios-instance-token' }),
  });
  const session = createLimrunDeviceSession(rawSession);
  if (session.platform !== 'ios') throw new Error('Expected iOS');
  await assert.rejects(session.installRemoteApp('https://assets.example/example.zip'), {
    details: {
      resultBundleId: '[REDACTED]',
      requestedBundleId: undefined,
      installedUserApps: ['com.example.echo.[REDACTED]'],
    },
  });
});
