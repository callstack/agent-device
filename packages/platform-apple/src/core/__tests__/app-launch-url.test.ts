import { beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { IOS_TEST_SIMULATOR } from './apple-core-stub-helpers.ts';
import { IOS_SIMULATOR_OPENURL_TIMEOUT_MS, IOS_SIMULATOR_TERMINATE_TIMEOUT_MS } from '../config.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn(actual.runCmd) };
});
// Keyboard intro preparation has its own coverage in ios-simulator-keyboard.test.ts.
vi.mock('../ios-simulator-keyboard.ts', () => ({ prepareIosSimulatorKeyboardIntros: vi.fn() }));
vi.mock('../simulator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../simulator.ts')>();
  return { ...actual, ensureBootedSimulator: vi.fn(actual.ensureBootedSimulator) };
});

import { AppError } from '@agent-device/kernel/errors';
import { runCmd } from '@agent-device/host-kit/command';
import { ensureBootedSimulator } from '../simulator.ts';
import {
  IOS_SIMULATOR_OPENURL_TIMEOUT_HINT,
  APP_LAUNCH_REASONS,
  openIosApp,
} from '../app-launch.ts';

const mockRunCmd = vi.mocked(runCmd);
const mockEnsureBootedSimulator = vi.mocked(ensureBootedSimulator);

beforeEach(() => {
  vi.resetAllMocks();
  mockEnsureBootedSimulator.mockResolvedValue();
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
});

test('iOS simulator URL relaunch terminates the app before opening the URL', async () => {
  await openIosApp(IOS_TEST_SIMULATOR, 'MyApp', {
    appBundleId: 'com.example.app',
    url: 'myapp://automation',
    terminateRunningApp: true,
  });

  assert.deepEqual(mockRunCmd.mock.calls, [
    [
      'xcrun',
      ['simctl', 'terminate', 'sim-1', 'com.example.app'],
      {
        allowFailure: true,
        timeoutMs: IOS_SIMULATOR_TERMINATE_TIMEOUT_MS,
      },
    ],
    [
      'xcrun',
      [
        'simctl',
        'spawn',
        'sim-1',
        'defaults',
        'write',
        'com.apple.Accessibility',
        'ApplicationAccessibilityEnabled',
        '-bool',
        'YES',
      ],
      { timeoutMs: 2000 },
    ],
    [
      'xcrun',
      ['simctl', 'openurl', 'sim-1', 'myapp://automation'],
      { timeoutMs: IOS_SIMULATOR_OPENURL_TIMEOUT_MS },
    ],
  ]);
});

test('a Simulator that never answers openurl fails the open at its own bound', async () => {
  mockRunCmd
    .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'xcrun timed out after 20000ms', { timeoutMs: 20_000 }),
    );

  const failure = await openIosApp(IOS_TEST_SIMULATOR, 'myapp://automation', {})
    .then(() => undefined)
    .catch((error: unknown) => error);

  assert.ok(failure instanceof AppError);
  assert.equal(failure.code, 'COMMAND_FAILED');
  assert.deepEqual(failure.details, {
    timeoutMs: IOS_SIMULATOR_OPENURL_TIMEOUT_MS,
    reason: APP_LAUNCH_REASONS.simulatorOpenUrlTimeout.reason,
    deviceId: IOS_TEST_SIMULATOR.id,
    hint: IOS_SIMULATOR_OPENURL_TIMEOUT_HINT,
  });
});

test('a request canceled while openurl runs stays a canceled request, not a timeout', async () => {
  const open = new AbortController();
  mockRunCmd.mockImplementation((_cmd, args, options) =>
    args.includes('defaults')
      ? Promise.resolve({ stdout: '', stderr: '', exitCode: 0 })
      : new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        }),
  );

  const pending = openIosApp(IOS_TEST_SIMULATOR, 'myapp://automation', {
    runnerOptions: { signal: open.signal },
  }).catch((error: unknown) => error);

  await vi.waitFor(() => assert.equal(mockRunCmd.mock.calls.length, 2));
  const canceled = new AppError('COMMAND_FAILED', 'request canceled');
  open.abort(canceled);

  assert.equal(await pending, canceled);
});

test('a URL simctl would truncate is refused before the app is touched', async () => {
  const fits = `myapp://x?q=${'a'.repeat(2_047 - 'myapp://x?q='.length)}`;
  await openIosApp(IOS_TEST_SIMULATOR, fits, {});
  assert.ok(mockRunCmd.mock.calls.some(([, args]) => args.includes(fits)));

  mockRunCmd.mockClear();
  const tooLong = `${fits}a`;
  for (const open of [
    () => openIosApp(IOS_TEST_SIMULATOR, tooLong, {}),
    () =>
      openIosApp(IOS_TEST_SIMULATOR, 'MyApp', {
        appBundleId: 'com.example.app',
        url: tooLong,
        terminateRunningApp: true,
      }),
  ]) {
    await assert.rejects(open, (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'INVALID_ARGS');
      assert.deepEqual(error.details, {
        reason: APP_LAUNCH_REASONS.simulatorUrlTooLong.reason,
        length: 2_048,
        maxLength: 2_047,
      });
      return true;
    });
  }
  assert.equal(mockRunCmd.mock.calls.length, 0);
});
