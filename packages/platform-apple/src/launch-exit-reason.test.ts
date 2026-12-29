import { expect, test, vi } from 'vitest';
import type { AppleToolRequest } from '@agent-device/contracts/platform-runtime-host';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { bindAppleAppStateRuntime } from './app-state-runtime.ts';
import { readSimulatorExitReason } from './launch-exit-reason.ts';
import { simulator } from './lifecycle.fixtures.ts';

const SUMMARY = '{"count":0,"finished":1}\n';

function fakeHost(logShow: () => Promise<string>, patterns = '') {
  const run = vi.fn(async (_request: AppleToolRequest, _signal?: AbortSignal) => ({
    exitCode: 0,
    stderr: '',
    stdout: await logShow(),
  }));
  const host = {
    appleTools: { run },
    hostEnvironment: { env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: patterns } },
  } as unknown as Parameters<typeof readSimulatorExitReason>[0];
  return { host, run };
}

function read(
  logShow: () => Promise<string>,
  patterns = '',
  signal = new AbortController().signal,
) {
  const { host, run } = fakeHost(logShow, patterns);
  const reason = readSimulatorExitReason(host, { device: simulator, scope: { signal } }, 4242);
  return { run, reason };
}

const logged = (eventMessage: string) => async () =>
  `${JSON.stringify({ eventMessage })}\n${SUMMARY}`;

test('the query names the launched process and the fatal messages of three system libraries', async () => {
  const { run, reason } = read(logged('App/Main.swift:3: Fatal error: boom'));
  await expect(reason).resolves.toBe('App/Main.swift:3: Fatal error: boom');
  expect(run).toHaveBeenCalledOnce();
  const { args, timeoutMs } = run.mock.calls[0]![0];
  expect(timeoutMs).toBeGreaterThan(0);
  expect(timeoutMs).toBeLessThanOrEqual(2_500);
  expect(args).toContain('1m');
  // An `NSLog` line has the app or Foundation as its sender, so no clause admits it.
  expect(args.at(-1)).toMatch(/^processIdentifier == 4242 AND \(\(senderImagePath == .*\)\)$/);
  expect(args.at(-1)!.match(/senderImagePath == "[^"]+"/g)).toEqual([
    'senderImagePath == "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"',
    'senderImagePath == "/usr/lib/swift/libswiftCore.dylib"',
    'senderImagePath == "/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore"',
  ]);
});

test('the reason is one line without known secrets', async () => {
  const { reason } = read(logged("reason: 'no token=abc123'\n*** First throw"));
  await expect(reason).resolves.toBe("reason: 'no token=[REDACTED]");
});

test.each([
  ['Fatal error: user-42 failed', String.raw`user-\d+`],
  ['Fatal error: user-42', String.raw`user-\d+$`],
  ['Fatal error: user-42 ', String.raw`user-\d+$`],
  ['Fatal error: user-42', String.raw`user-\d+\n`],
  ['Fatal error: user-42 ', String.raw`user-\d+\n`],
  ['Fatal error: user-42 ', String.raw`user-\d+[ ]`],
  ['Fatal error: user-42 ', String.raw`user-\d+ +\n`],
  ['Fatal error: user-42', String.raw`user-\d+$,^$`],
  ['Fatal error: user-42 ', String.raw`user-\d+$|\s+$`],
  [`Fatal error: ${'user-42 '.repeat(100)}end`, String.raw`(?:user-\d+ )+end$`],
])('there is no reason when the line %j matches the pattern %s', async (message, pattern) => {
  await expect(read(logged(message), pattern).reason).resolves.toBeUndefined();
});

test('a pattern that does not match leaves the reason', async () => {
  const { reason } = read(logged('Fatal error: user-42 '), String.raw`order-\d+$`);
  await expect(reason).resolves.toBe('Fatal error: user-42');
});

test.each(['\r', '\n', '\u2028', '\u2029'])('the reason ends at %j', async (lineBreak) => {
  const { reason } = read(logged(`Fatal error: boom${lineBreak}more`));
  await expect(reason).resolves.toBe('Fatal error: boom');
});

test('a state read that leaves too little time starts no query', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { host, run } = fakeHost(logged('App/Main.swift:3: Fatal error: boom'));
  const { signal } = new AbortController();
  const appState = async () => {
    vi.setSystemTime(Date.now() + 3_000);
    return { applicationState: 'notRunning' };
  };
  const operations = bindAppleAppStateRuntime(
    { appleApplications: { hasLiveRunnerSession: async () => true } },
    {
      device: simulator,
      signal,
      resolveInteractor: async () => ({ appState }) as unknown as Interactor,
      readExitReason: (...launch) =>
        readSimulatorExitReason(host, { device: simulator, scope: { signal } }, ...launch),
    },
  );
  const read = (leftMs: number) =>
    operations.appState({
      appBundleId: 'com.example.app',
      launchedPid: 4242,
      requestDeadlineAtMs: Date.now() + leftMs,
    });
  expect((await read(7_000)).exitReason).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect((await read(9_000)).exitReason).toBe('App/Main.swift:3: Fatal error: boom');
  vi.useRealTimers();
});

test('a canceled request shows no reason', async () => {
  const controller = new AbortController();
  const { run, reason } = read(
    async () => {
      controller.abort();
      return await logged('Fatal error: boom')();
    },
    '',
    controller.signal,
  );
  await expect(reason).resolves.toBeUndefined();
  expect(run.mock.calls[0]![1]).toBe(controller.signal);
});

test.each([
  ['has no fatal message', async () => SUMMARY],
  ['has a message that is no text', async () => '{"eventMessage":{}}\n'],
  ['is unreadable', async () => 'log: failed'],
  [
    'fails or exceeds its time limit',
    async () => {
      throw new Error('timed out');
    },
  ],
])('a log that %s gives no reason', async (_label, logShow) => {
  await expect(read(logShow).reason).resolves.toBeUndefined();
});
