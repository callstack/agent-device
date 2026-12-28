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

test.each([
  [
    'a secret and a call stack',
    "reason: 'no token=abc123'\n*** First throw",
    '',
    "reason: 'no token=[REDACTED]",
  ],
  [
    'a configured pattern',
    'Fatal error: user-42 failed',
    String.raw`user-\d+`,
    'Fatal error: [REDACTED] failed',
  ],
  [
    'a pattern for the end of the line',
    'Fatal error: user-42',
    String.raw`user-\d+$`,
    'Fatal error: [REDACTED]',
  ],
  [
    'a pattern for the line break',
    'Fatal error: user-42',
    String.raw`user-\d+\n`,
    'Fatal error: [REDACTED]',
  ],
  [
    'a pattern for a space at the end of the message',
    'Fatal error: user-42 ',
    String.raw`user-\d+[ ]`,
    'Fatal error: [REDACTED]',
  ],
  [
    'a pattern for the end of the line before a trimmed space',
    'Fatal error: user-42 ',
    String.raw`user-\d+$`,
    'Fatal error: [REDACTED]',
  ],
  [
    'a pattern for the end of the line beside one for an empty line',
    'Fatal error: user-42',
    String.raw`user-\d+$,^$`,
    'Fatal error: [REDACTED]',
  ],
])('the reason hides %s', async (_label, message, patterns, expected) => {
  await expect(read(logged(message), patterns).reason).resolves.toBe(expected);
});

test.each(['\r', '\n', '\u2028', '\u2029'])('the reason ends at %j', async (lineBreak) => {
  const { reason } = read(logged(`Fatal error: boom${lineBreak}more`));
  await expect(reason).resolves.toBe('Fatal error: boom');
});

test('a value at the end of a long line is hidden before the line is cut', async () => {
  const message = `Fatal error: ${'user-42 '.repeat(100)}end`;
  const reason = await read(logged(message), String.raw`(?:user-\d+ )+end$`).reason;
  expect(reason).toBe('Fatal error: [REDACTED]');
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
