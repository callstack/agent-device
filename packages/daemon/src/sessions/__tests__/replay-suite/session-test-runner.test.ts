import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi } from 'vitest';
import fs from 'node:fs';
import * as path from 'node:path';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import {
  mockResolveTargetDevice,
  makeSessionStore,
  makeSession,
  noopInvoke,
  assertInvalidArgsMessage,
} from '../../../__tests__/support/handlers/session-test-harness.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';

import {
  mkdtempForTestSync,
  bindTestCommandHost,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

bindTestCommandHost();

// Opening a Simulator schedules a best-effort runner prewarm that outlives the request; a real one
// would spawn xcodebuild after this file finished and land in whichever file the worker runs next.
vi.mock('@agent-device/platform-apple/runner/operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/runner/operations')>();
  return {
    ...actual,
    prewarmAppleRunnerCache: vi.fn(),
    prewarmIosRunnerSession: vi.fn(),
    notifyIosRunnerAppRelaunched: vi.fn(async () => {}),
    hasLiveIosRunnerSession: vi.fn(() => false),
    stopIosRunnerSession: vi.fn(async () => {}),
  };
});

test('session_list includes device_udid and ios_simulator_device_set for iOS sessions', async () => {
  const sessionStore = makeSessionStore();
  sessionStore.publish(
    'ios-scoped',
    makeSession('ios-scoped', {
      platform: 'apple',
      id: 'DEF-456',
      name: 'iPhone 16',
      kind: 'simulator',
      booted: true,
      simulatorSetPath: '/tmp/tenant-a/simulators',
    }),
  );
  sessionStore.publish(
    'android-1',
    makeSession('android-1', {
      platform: 'android',
      id: 'emulator-5554',
      name: 'Pixel Emulator',
      kind: 'emulator',
      booted: true,
    }),
  );
  sessionStore.publish(
    'macos-1',
    makeSession('macos-1', {
      platform: 'apple',
      appleOs: 'macos',
      id: 'host-macos-local',
      name: 'Host Mac',
      kind: 'device',
      target: 'desktop',
      booted: true,
    }),
  );

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: 'default', command: 'session_list', positionals: [] },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(response).toBeTruthy();
  expect(response?.ok).toBe(true);
  if (response && response.ok) {
    const sessions = response.data?.sessions as Array<Record<string, unknown>>;
    expect(Array.isArray(sessions)).toBeTruthy();
    const iosScoped = sessions.find((s) => s.name === 'ios-scoped');
    expect(iosScoped?.device_udid).toBe('DEF-456');
    expect(iosScoped?.ios_simulator_device_set).toBe('/tmp/tenant-a/simulators');
    const android = sessions.find((s) => s.name === 'android-1');
    const macos = sessions.find((s) => s.name === 'macos-1');
    expect(android?.device_udid).toBe(undefined);
    expect(android?.ios_simulator_device_set).toBe(undefined);
    expect(android?.device_id).toBe('emulator-5554');
    expect(macos?.device_id).toBe('host-macos-local');
    expect(macos?.device_udid).toBe(undefined);
    expect(macos?.ios_simulator_device_set).toBe(undefined);
  }
});

test('test filters replay scripts by context platform and skips untyped files', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-filter-');
  fs.writeFileSync(path.join(root, '01-android.ad'), 'context platform=android\nopen "Demo"\n');
  fs.writeFileSync(path.join(root, '02-ios.ad'), 'context platform=ios\nopen "Settings"\n');
  fs.writeFileSync(path.join(root, '03-untyped.ad'), 'open "Calculator"\n');

  const invoked: DaemonRequest[] = [];
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      flags: { platform: 'android' },
      meta: { cwd: root, requestId: 'suite-filter' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async (req) => {
      invoked.push(req);
      return { ok: true, data: {} };
    },
  });

  expect(response?.ok).toBeTruthy();
  expect(invoked.length).toBe(1);
  expect(invoked[0]?.flags?.platform).toBe('android');
  expect(invoked[0]?.session).toBe('default:test:suite-filter:1-01-android:attempt-1');
  if (response?.ok) {
    expect(response.data?.passed).toBe(1);
    expect(response.data?.failed).toBe(0);
    expect(response.data?.skipped).toBe(1);
    const tests = response.data?.tests as Array<Record<string, unknown>> | undefined;
    expect(tests?.length).toBe(2);
    const android = tests?.find((entry) => String(entry.file).endsWith('01-android.ad'));
    const untyped = tests?.find((entry) => String(entry.file).endsWith('03-untyped.ad'));
    expect(android?.status).toBe('passed');
    expect(untyped?.status).toBe('skipped');
    expect(untyped?.reason).toBe('skipped-by-filter');
  }
});

test('test binds each replay script to its declared platform metadata', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-platforms-');
  const scripts = ['01-android.ad', '02-ios.ad'];
  fs.writeFileSync(path.join(root, scripts[0]!), 'context platform=android\nopen "Demo"\n');
  fs.writeFileSync(path.join(root, scripts[1]!), 'context platform=ios\nopen "Settings"\n');

  // Directory expansion deliberately PRESERVES filesystem order to match Maestro — only glob
  // expansion sorts, and `preserves Maestro directory filesystem order` pins that. So this test
  // cannot assume two freshly written files enumerate in creation order; on filesystems where
  // they do not, the platform-to-script binding it asserts appears reversed. Pinning the
  // enumeration keeps the subject (each script binds to ITS declared platform, and session
  // numbering follows discovery order) without depending on the host filesystem.
  // Only this suite's own directory is intercepted, and the spy is restored in a `finally`.
  // A mock that asserted on its argument, or that leaked past a throw, would fire from inside
  // `fs` for whatever else shares the worker — which surfaces as a worker crash with no failed
  // test rather than a readable assertion.
  const realOpendirSync = fs.opendirSync;
  const opendirSync = vi.spyOn(fs, 'opendirSync').mockImplementation(((directory, ...rest) => {
    if (directory !== root) return realOpendirSync(directory, ...(rest as []));
    let index = 0;
    return {
      readSync: () => {
        const name = scripts[index++];
        if (!name) return null;
        return { name, isDirectory: () => false, isFile: () => true } as fs.Dirent;
      },
      closeSync: () => {},
    } as fs.Dir;
  }) as typeof fs.opendirSync);

  const invoked: DaemonRequest[] = [];
  let response;
  try {
    response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: 'default',
        command: 'test',
        positionals: [root],
        meta: { cwd: root, requestId: 'suite-platforms' },
      },
      sessionName: 'default',
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      invoke: async (req) => {
        invoked.push(req);
        return { ok: true, data: {} };
      },
    });
  } finally {
    opendirSync.mockRestore();
  }

  expect(response?.ok).toBeTruthy();
  expect(invoked.map((req) => req.flags?.platform)).toEqual(['android', 'ios']);
  expect(invoked.map((req) => req.session)).toEqual([
    'default:test:suite-platforms:1-01-android:attempt-1',
    'default:test:suite-platforms:2-02-ios:attempt-1',
  ]);
  if (response?.ok) {
    expect(response.data?.passed).toBe(2);
    expect(response.data?.failed).toBe(0);
    expect(response.data?.skipped).toBe(0);
  }
});

test('test cleans up suite-owned sessions after each executed script', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-cleanup-');
  fs.writeFileSync(path.join(root, '01-android.ad'), 'context platform=android\nopen "Demo"\n');

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root, requestId: 'suite-cleanup' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async (req) => {
      sessionStore.publish(
        req.session,
        makeSession(req.session, {
          platform: 'android',
          id: 'emulator-5554',
          name: 'Pixel',
          kind: 'emulator',
          booted: true,
        }),
      );
      return { ok: true, data: {} };
    },
  });

  expect(response?.ok).toBeTruthy();
  expect(sessionStore.get('default:test:suite-cleanup:1-01-android:attempt-1')).toBe(undefined);
});

test('test retries failed scripts with fresh suite-owned sessions', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-retries-');
  fs.writeFileSync(
    path.join(root, '01-retry.ad'),
    'context platform=android retries=9\nopen "Demo"\n',
  );

  const invoked: DaemonRequest[] = [];
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root, requestId: 'suite-retries' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async (req) => {
      invoked.push(req);
      if (invoked.length < 4) {
        return {
          ok: false,
          error: {
            code: 'ASSERTION_FAILED',
            message: 'expected selector to exist',
          },
        };
      }
      return { ok: true, data: {} };
    },
  });

  expect(response?.ok).toBeTruthy();
  expect(invoked.map((req) => req.session)).toEqual([
    'default:test:suite-retries:1-01-retry:attempt-1',
    'default:test:suite-retries:1-01-retry:attempt-2',
    'default:test:suite-retries:1-01-retry:attempt-3',
    'default:test:suite-retries:1-01-retry:attempt-4',
  ]);
  if (response?.ok) {
    expect(response.data?.passed).toBe(1);
    expect(response.data?.failed).toBe(0);
    const tests = response.data?.tests as Array<Record<string, unknown>> | undefined;
    expect(tests?.[0]?.status).toBe('passed');
    expect(tests?.[0]?.attempts).toBe(4);
  }
});

test('test applies per-script timeout and writes attempt artifacts', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-timeout-');
  const screenshotPath = path.join(root, 'capture.png');
  fs.writeFileSync(screenshotPath, 'screenshot');
  fs.writeFileSync(
    path.join(root, '01-timeout.ad'),
    'context platform=android timeout=10\nscreenshot "./capture.png"\nopen "Demo"\n',
  );

  let invocationCount = 0;
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root, requestId: 'suite-timeout' },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async (_req) => {
      invocationCount += 1;
      if (invocationCount === 1) {
        return { ok: true, data: { path: screenshotPath } };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { ok: true, data: {} };
    },
  });

  expect(response?.ok).toBeTruthy();
  if (response?.ok) {
    expect(response.data?.failed).toBe(1);
    const tests = response.data?.tests as Array<Record<string, unknown>> | undefined;
    expect(tests?.[0]?.status).toBe('failed');
    expect(tests?.[0]?.attempts).toBe(1);
    const artifactsDir = tests?.[0]?.artifactsDir;
    expect(typeof artifactsDir).toBe('string');
    const attemptDir = path.join(artifactsDir as string, 'attempt-1');
    expect(fs.existsSync(path.join(attemptDir, 'replay.ad'))).toBe(true);
    expect(fs.existsSync(path.join(attemptDir, 'capture.png'))).toBe(true);
    expect(fs.existsSync(path.join(attemptDir, 'replay-timing.ndjson'))).toBe(true);
    expect(fs.existsSync(path.join(attemptDir, 'result.txt'))).toBe(true);
    expect(fs.existsSync(path.join(attemptDir, 'failure.txt'))).toBe(true);
    const timingLines = fs
      .readFileSync(path.join(attemptDir, 'replay-timing.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(timingLines.some((line) => line.type === 'replay_test_attempt_start')).toBe(true);
    expect(timingLines.some((line) => line.type === 'replay_action_start')).toBe(true);
    expect(
      timingLines.some(
        (line) => line.type === 'replay_test_attempt_stop' && line.timedOut === true,
      ),
    ).toBe(true);
    const resultText = fs.readFileSync(path.join(attemptDir, 'result.txt'), 'utf8');
    expect(resultText).toMatch(/status: failed/);
    expect(resultText).toMatch(/hint: Replay test timeouts are cooperative/);
  }
});

test('open does not retain a session when the request was canceled before completion', async () => {
  const sessionStore = makeSessionStore();
  const requestId = 'open-canceled-before-store';
  mockResolveTargetDevice.mockResolvedValue({
    platform: 'apple',
    id: 'sim-1',
    name: 'iPhone 17 Pro',
    kind: 'simulator',
    target: 'mobile',
    booted: true,
  } as any);

  markRequestCanceled(requestId);
  try {
    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: 'default',
        command: 'open',
        positionals: ['com.apple.Preferences'],
        flags: { platform: 'ios' },
        meta: { requestId },
      },
      sessionName: 'default',
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      invoke: noopInvoke,
    });

    expect(response?.ok).toBe(false);
    if (response && !response.ok) {
      expect(response.error.code).toBe('COMMAND_FAILED');
      expect(response.error.message).toBe('request canceled');
    }
    expect(sessionStore.get('default')).toBeUndefined();
  } finally {
    clearRequestCanceled(requestId);
  }
});

test('test returns invalid args when no replay scripts match the platform filter', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-empty-filter-');
  fs.writeFileSync(path.join(root, '01-ios.ad'), 'context platform=ios\nopen "Settings"\n');

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      flags: { platform: 'android' },
      meta: { cwd: root },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  assertInvalidArgsMessage(
    response,
    'No replay tests matched for --platform android: 1 declaring another platform. Run a source that declares android, or drop --platform.',
  );
});

test('test rejects duplicate replay test metadata in the context header', async () => {
  const sessionStore = makeSessionStore();
  const root = mkdtempForTestSync('agent-device-test-suite-metadata-');
  const source = path.join(root, '01-invalid.ad');
  fs.writeFileSync(
    source,
    'context platform=ios timeout=1000\ncontext timeout=2000\nopen "Demo"\n',
  );

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'test',
      positionals: [root],
      meta: { cwd: root },
    },
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  assertInvalidArgsMessage(
    response,
    `${source}: Conflicting replay test metadata "timeoutMs" in context header: 1000 vs 2000.`,
  );
});
