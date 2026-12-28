import { expect, test, vi } from 'vitest';
import type { AppleToolRequest } from '@agent-device/contracts/platform-runtime-host';
import { readSimulatorExitReason } from './launch-exit-reason.ts';
import { simulator } from './lifecycle.fixtures.ts';

const SUMMARY = '{"count":0,"finished":1}\n';

function read(logShow: () => Promise<string>, patterns = '') {
  const run = vi.fn(async (_request: AppleToolRequest) => ({
    exitCode: 0,
    stderr: '',
    stdout: await logShow(),
  }));
  const host = {
    appleTools: { isXcrunAvailable: async () => true, run },
    hostEnvironment: { env: { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: patterns } },
  } as unknown as Parameters<typeof readSimulatorExitReason>[0];
  const { signal } = new AbortController();
  return { run, reason: readSimulatorExitReason(host, simulator, 4242, signal) };
}

const logged = (eventMessage: string) => async () =>
  `${JSON.stringify({ eventMessage })}\n${SUMMARY}`;

test('the query names the launched process and the fatal messages of three system libraries', async () => {
  const { run, reason } = read(logged('App/Main.swift:3: Fatal error: boom'));
  await expect(reason).resolves.toBe('App/Main.swift:3: Fatal error: boom');
  expect(run).toHaveBeenCalledOnce();
  const { args, timeoutMs } = run.mock.calls[0]![0];
  expect(timeoutMs).toBe(2_500);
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
])('the reason hides %s', async (_label, message, patterns, expected) => {
  await expect(read(logged(message), patterns).reason).resolves.toBe(expected);
});

test('a long reason is cut', async () => {
  expect((await read(logged('x'.repeat(900))).reason)!.length).toBe(400);
});

test.each([
  ['has no fatal message', async () => SUMMARY],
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
