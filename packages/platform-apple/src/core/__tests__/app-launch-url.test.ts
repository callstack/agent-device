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

test('a simulator URL is sent percent-encoded, keeping existing escapes', async () => {
  await openIosApp(IOS_TEST_SIMULATOR, 'myapp://x?q={"a":[1]}&n=zażółć&s=%20&p=100%#top#2', {});

  assert.equal(
    mockRunCmd.mock.calls.at(-1)?.[1].at(-1),
    'myapp://x?q=%7B%22a%22:%5B1%5D%7D&n=za%C5%BC%C3%B3%C5%82%C4%87&s=%20&p=100%25#top%232',
  );
});

test('a URL that fits raw but not encoded is refused', async () => {
  const url = `myapp://x?q=${'{'.repeat(700)}`;

  await assert.rejects(openIosApp(IOS_TEST_SIMULATOR, url, {}), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, APP_LAUNCH_REASONS.simulatorUrlTooLong.reason);
    assert.equal(error.details?.length, 'myapp://x?q='.length + 700 * 3);
    return true;
  });
  assert.equal(mockRunCmd.mock.calls.length, 0);
});

test('the authority is measured and sent encoded', async () => {
  for (const [raw, sent] of [
    ['myapp://検索/?q=1', 'myapp://%E6%A4%9C%E7%B4%A2/?q=1'],
    ['https://例え.jp:8080/a', 'https://xn--r8jz45g.jp:8080/a'],
    ['myapp://[::1]/a', 'myapp://[::1]/a'],
    ['myapp:/a', 'myapp:///a'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
  ] as const) {
    mockRunCmd.mockClear();
    await openIosApp(IOS_TEST_SIMULATOR, raw, {});
    assert.equal(mockRunCmd.mock.calls.at(-1)?.[1].at(-1), sent);
  }
});

test('a non-ASCII host counts against the limit as sent', async () => {
  // Each URL is at most 2,047 bytes raw and longer once its host is encoded.
  for (const prefix of ['myapp://検索/?q=', 'https://例え.jp/?q=']) {
    const url = prefix + 'a'.repeat(2_047 - Buffer.byteLength(prefix));
    await assert.rejects(openIosApp(IOS_TEST_SIMULATOR, url, {}), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, APP_LAUNCH_REASONS.simulatorUrlTooLong.reason);
      return true;
    });
  }
  assert.equal(mockRunCmd.mock.calls.length, 0);
});
