import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { runCmdBackground } from '@agent-device/host-kit/command';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { buildSimulatorInput } from './build.ts';
import { sendSimulatorContact, type SimulatorContact } from './contact.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: vi.fn(),
}));
vi.mock('./build.ts', () => ({ buildSimulatorInput: vi.fn(async () => '/cache/simulator-input') }));
vi.mock('../simulator-display/build.ts', () => ({
  selectedDisplayToolchain: () => ({ developerDir: '/xcode', key: 'xcode' }),
}));

const UDID = '00000000-0000-4000-8000-000000000001';
const TAP: SimulatorContact = {
  udid: UDID,
  expectedPid: 42,
  points: [
    { x: 10, y: 20, ms: 0 },
    { x: 10, y: 20, ms: 50 },
  ],
  settledScroll: false,
};
const COMPLETE = { ok: true, delivery: 'complete' };

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

function helper(options: { pid?: number } = { pid: 7 }) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdin, stdout, pid: options.pid });
  const exit = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
  const started = Promise.withResolvers<void>();
  let sent = '';
  stdin.setEncoding('utf8').on('data', (chunk: string) => (sent += chunk));
  let lifetime: AbortSignal | undefined;
  vi.mocked(runCmdBackground).mockImplementationOnce((_, _args, run) => {
    lifetime = run?.signal;
    lifetime?.addEventListener('abort', () => exit.reject(new Error('killed')), { once: true });
    started.resolve();
    return { child, wait: exit.promise };
  });
  return {
    started: started.promise,
    exit,
    sent: () => sent,
    inputEnded: () => stdin.writableEnded,
    wasKilled: () => lifetime?.aborted === true,
    async answer(report: unknown) {
      stdout.write(typeof report === 'string' ? report : `${JSON.stringify(report)}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
    },
  };
}

/** The error of a contact, and the proof that its helper ran only once. */
async function failureOf(contact: Promise<void>, helpers = 1): Promise<AppError> {
  const error = await contact.then(
    () => assert.fail('the contact resolved'),
    (error: unknown) => error,
  );
  assert(error instanceof AppError);
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, helpers);
  return error;
}

test('a confirmed contact resolves, and the plan names the process that must get it', async () => {
  const run = helper();
  const contact = sendSimulatorContact(TAP);
  await run.started;
  await run.answer(COMPLETE);
  await contact;
  const [command, args, options] = vi.mocked(runCmdBackground).mock.calls[0]!;
  assert.equal(command, 'xcrun');
  assert.deepEqual(args.slice(-3), ['spawn', UDID, '/cache/simulator-input']);
  assert.equal(options?.envOverrides?.DEVELOPER_DIR, '/xcode');
  assert.deepEqual(JSON.parse(run.sent()), {
    expectedPid: 42,
    points: [
      [10, 20, 0],
      [10, 20, 50],
    ],
    settled: false,
  });
  assert.equal(run.wasKilled(), false);
});

test.each([
  ['udid', { udid: 'booted' }],
  ['process 0', { expectedPid: 0 }],
  ['a fraction of a process', { expectedPid: 1.5 }],
  ['one point', { points: [{ x: 1, y: 1, ms: 0 }] }],
  [
    'a late start',
    {
      points: [
        { x: 1, y: 1, ms: 5 },
        { x: 1, y: 2, ms: 9 },
      ],
    },
  ],
  [
    'falling times',
    {
      points: [
        { x: 1, y: 1, ms: 0 },
        { x: 1, y: 2, ms: 9 },
        { x: 1, y: 3, ms: 8 },
      ],
    },
  ],
  [
    'no duration',
    {
      points: [
        { x: 1, y: 1, ms: 0 },
        { x: 1, y: 2, ms: 0 },
      ],
    },
  ],
  [
    'a point off the screen',
    {
      points: [
        { x: -1, y: 1, ms: 0 },
        { x: 1, y: 2, ms: 9 },
      ],
    },
  ],
  [
    'no number',
    {
      points: [
        { x: Number.NaN, y: 1, ms: 0 },
        { x: 1, y: 2, ms: 9 },
      ],
    },
  ],
  ['a scroll that goes nowhere', { settledScroll: true }],
] as const)('refuses %s before it starts anything', async (_, change) => {
  const error = await failureOf(sendSimulatorContact({ ...TAP, ...change }), 0);
  assert.equal(error.code, 'INVALID_ARGS');
  assert.equal(error.details?.dispatched, 'no');
  assert.equal(vi.mocked(buildSimulatorInput).mock.calls.length, 0);
});

test.each([
  ['foreground-changed', 'none', 'no'],
  ['foreground-changed', 'cancelled', 'unknown'],
  ['wrong-receiver', 'unconfirmed', 'unknown'],
  ['input-lost', 'unconfirmed', 'unknown'],
  ['sender-hung', 'unconfirmed', 'unknown'],
] as const)(
  '%s with delivery %s discloses %s and is not retried',
  async (reason, delivery, dispatched) => {
    const run = helper();
    const contact = failureOf(sendSimulatorContact(TAP));
    await run.started;
    await run.answer({ ok: false, delivery, reason, message: 'why' });
    const { details, message } = await contact;
    assert.equal(message, 'why');
    assert.deepEqual(
      [details?.reason, details?.delivery, details?.dispatched, details?.retriable],
      [reason, delivery, dispatched, false],
    );
  },
);

test.each([
  ['nothing', ''],
  ['half a line', '{"ok":true,"delivery":"complete"}'],
  ['no JSON', 'Child process terminated\n'],
  ['null', 'null\n'],
  ['an unknown delivery', '{"ok":true,"delivery":"sent"}\n'],
  ['a failure without a reason', '{"ok":false,"delivery":"none"}\n'],
] as const)('%s as the report counts as a touch that may have acted', async (_, output) => {
  const run = helper();
  const contact = failureOf(sendSimulatorContact(TAP));
  await run.started;
  await run.answer(output);
  const { details } = await contact;
  assert.deepEqual([details?.reason, details?.dispatched], ['no-report', 'unknown']);
});

test('a success without the lift is a failure', async () => {
  const run = helper();
  const contact = failureOf(sendSimulatorContact(TAP));
  await run.started;
  await run.answer({ ok: true, delivery: 'unconfirmed' });
  assert.equal((await contact).details?.dispatched, 'unknown');
});

test('a helper that never started sent nothing', async () => {
  const run = helper({});
  const contact = failureOf(sendSimulatorContact(TAP));
  await run.started;
  run.exit.reject(new Error('ENOENT'));
  const { details } = await contact;
  assert.deepEqual([details?.reason, details?.dispatched], ['helper-not-started', 'no']);
});

test('an abort before the start sends nothing and builds nothing', async () => {
  const error = await failureOf(sendSimulatorContact({ ...TAP, signal: AbortSignal.abort() }), 0);
  assert(isRequestCanceledError(error));
  assert.equal(error.details?.dispatched, 'no');
  assert.equal(vi.mocked(buildSimulatorInput).mock.calls.length, 0);
});

test('an abort during the contact ends the input and waits for the helper to say what happened', async () => {
  const run = helper();
  const controller = new AbortController();
  let settled = false;
  const contact = failureOf(sendSimulatorContact({ ...TAP, signal: controller.signal }));
  void contact.finally(() => (settled = true));
  await run.started;
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.inputEnded(), true);
  assert.equal(settled, false);
  assert.equal(run.wasKilled(), false);
  await run.answer({ ok: false, delivery: 'cancelled', reason: 'stopped', message: 'stopped' });
  const error = await contact;
  assert(isRequestCanceledError(error));
  assert.deepEqual([error.details?.delivery, error.details?.dispatched], ['cancelled', 'unknown']);
});

test('an abort that comes too late does not hide that the contact completed', async () => {
  const run = helper();
  const controller = new AbortController();
  const contact = failureOf(sendSimulatorContact({ ...TAP, signal: controller.signal }));
  await run.started;
  controller.abort();
  await run.answer(COMPLETE);
  const error = await contact;
  assert(isRequestCanceledError(error));
  assert.deepEqual([error.details?.delivery, error.details?.dispatched], ['complete', 'unknown']);
});

test('a helper that ignores the end of its input is killed, and its touch may have acted', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = helper();
  const contact = failureOf(sendSimulatorContact(TAP));
  await run.started;
  await vi.advanceTimersByTimeAsync(25_050);
  assert.equal(run.inputEnded(), true);
  assert.equal(run.wasKilled(), false);
  await vi.advanceTimersByTimeAsync(5_000);
  assert.equal(run.wasKilled(), true);
  const { details } = await contact;
  assert.deepEqual([details?.reason, details?.dispatched], ['no-report', 'unknown']);
});
