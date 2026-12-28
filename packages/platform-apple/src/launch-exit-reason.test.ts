import { expect, test, vi } from 'vitest';
import type { AppleToolRequest } from '@agent-device/contracts/platform-runtime-host';
import { readSimulatorExitReason } from './launch-exit-reason.ts';
import { simulator } from './lifecycle.fixtures.ts';

const APP = '/sim/data/Containers/Bundle/Application/1/Demo.app';
const UIKIT = '/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore';
const SCENE = 'Application failed to launch: UIScene life cycle is required.';

function row(eventMessage: string, overrides: Record<string, unknown> = {}): string {
  const timestamp = new Date().toISOString();
  return JSON.stringify({
    eventMessage,
    senderImagePath: UIKIT,
    subsystem: '',
    timestamp,
    ...overrides,
  });
}

function read(
  logShow: (signal?: AbortSignal) => Promise<string>,
  env: Record<string, string> = {},
  signal = new AbortController().signal,
) {
  const run = vi.fn(async (request: AppleToolRequest, runSignal?: AbortSignal) => ({
    exitCode: 0,
    stderr: '',
    stdout: request.args.includes('get_app_container') ? `${APP}\n` : await logShow(runSignal),
  }));
  const host = {
    appleTools: { isXcrunAvailable: async () => true, run },
    hostEnvironment: { env },
  } as unknown as Parameters<typeof readSimulatorExitReason>[0];
  const launch = { appBundleId: 'com.example.app', launchedAtMs: performance.now() - 1_000 };
  return { run, reason: readSimulatorExitReason(host, simulator, launch, signal) };
}

test.each([
  [
    'a failed UIKit check',
    `failure in void _Check(void)_block_invoke (UIApp.m:106) : ${SCENE}`,
    SCENE,
  ],
  [
    'an uncaught exception with its secret and call stack',
    "*** Terminating app due to uncaught exception 'E', reason: 'no token=abc123'\n*** First throw",
    "*** Terminating app due to uncaught exception 'E', reason: 'no token=[REDACTED]",
  ],
  [
    'a Swift fatal error',
    'App/Main.swift:3: Fatal error: boom',
    'App/Main.swift:3: Fatal error: boom',
  ],
])('the last event gives the reason of %s', async (_label, message, expected) => {
  const stdout = [row('starting'), row(message), '{"count":2,"finished":1}', ''].join('\n');
  const { run, reason } = read(async () => stdout);
  await expect(reason).resolves.toBe(expected);
  expect(run.mock.calls[1]![0].args).toContain(
    `eventType == logEvent AND processImagePath BEGINSWITH "${APP}/"`,
  );
});

test('the reason takes the configured app-log redaction and a length limit', async () => {
  const { reason } = read(async () => row(`user-42 ${'x'.repeat(900)}`), {
    AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'user-\\d+',
  });
  const text = await reason;
  expect(text).toMatch(/^\[REDACTED\] x+/);
  expect(text!.length).toBeLessThanOrEqual(400);
});

test.each([
  ['a system subsystem event', row('sent handshake', { subsystem: 'com.apple.FrontBoard' })],
  ['a line of the app itself', row('bye', { senderImagePath: `${APP}/Demo` })],
  ['an earlier launch', row(SCENE, { timestamp: '2020-01-01 00:00:00.000000+0100' })],
  ['no event', '{"count":0,"finished":1}\n'],
  ['an unreadable row', '{"eventMessage"'],
])('a log that ends with %s gives no reason', async (_label, stdout) => {
  await expect(read(async () => stdout).reason).resolves.toBeUndefined();
});

test('a failed read gives no reason', async () => {
  const { reason } = read(async () => {
    throw new Error('log show failed');
  });
  await expect(reason).resolves.toBeUndefined();
});

test('a read past its time limit is stopped and gives no reason', async () => {
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  const { reason } = read(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason));
        limit.abort();
      }),
  );
  await expect(reason).resolves.toBeUndefined();
  expect(timeout).toHaveBeenCalledWith(2_500);
  timeout.mockRestore();
});
