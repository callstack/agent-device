import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import { attachSnapshotViewportEvidence } from '@agent-device/contracts/snapshot-private-evidence';
import { bindNativeGestures } from './gestures.ts';
import { runCmdBackground } from '@agent-device/host-kit/command';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import { simulatorAddressFor } from '../core/simctl.ts';
import { ios } from '../snapshot-route.fixtures.ts';
import { buildSimulatorInput } from './build.ts';
import {
  prewarmSimulatorInput,
  sendSimulatorContact,
  sendSimulatorEdit,
  type SimulatorContact,
} from './contact.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: vi.fn(),
}));
vi.mock('./build.ts', () => ({ buildSimulatorInput: vi.fn(async () => '/cache/simulator-input') }));
vi.mock('../simulator-display/build.ts', () => ({
  selectedDisplayToolchain: () => ({ developerDir: '/xcode', key: 'xcode' }),
}));

const UDID = '00000000-0000-4000-8000-000000000001';
const address = (id = UDID, simulatorSetPath?: string) =>
  simulatorAddressFor({ ...ios, id, simulatorSetPath });
const TAP: SimulatorContact = {
  address: address(),
  expectedPid: 42,
  points: [
    { x: 10, y: 20, ms: 0 },
    { x: 10, y: 20, ms: 50 },
  ],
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
    reply: (report: unknown) => stdout.write(JSON.stringify(report) + '\n'),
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
async function failureOf(contact: Promise<unknown>, helpers = 1): Promise<AppError> {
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
      [0, 10, 20],
      [50, 10, 20],
    ],
  });
  assert.equal(run.wasKilled(), false);
});

test.each([
  ['udid', { address: address('booted') }],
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
] as const)('refuses %s before it starts anything', async (_, change) => {
  const error = await failureOf(sendSimulatorContact({ ...TAP, ...change }), 0);
  assert.equal(error.code, 'INVALID_ARGS');
  assert.equal(error.details?.reason, 'invalid-plan');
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
  ['oversized success', ' '.repeat(16384) + JSON.stringify(COMPLETE) + '\n'],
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

function scroll(signal: AbortSignal, endY = 20): Promise<void> {
  return sendSimulatorContact({
    ...TAP,
    runtimeLifetime: signal,
    signal,
    points: [
      { x: 10, y: 80, ms: 0 },
      { x: 10, y: endY, ms: 250 },
    ],
  });
}

test('two confirmed passes reuse one supervisor and send separate plans', async () => {
  const request = new AbortController();
  const run = helper();
  const first = scroll(request.signal);
  await run.started;
  run.reply(COMPLETE);
  await first;
  const second = scroll(request.signal, 30);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 1);
  assert.deepEqual(
    run
      .sent()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).points[1][2]),
    [20, 30],
  );
  run.reply(COMPLETE);
  await second;
  assert.equal(run.inputEnded(), false);
  request.abort();
  assert.equal(run.inputEnded(), true);
  await run.answer('');
});

test('a different runtime needs another supervisor even on the same device', async () => {
  const a = new AbortController();
  const b = new AbortController();
  for (const request of [a, b]) {
    const run = helper();
    const pass = scroll(request.signal);
    await run.started;
    run.reply(COMPLETE);
    await pass;
    request.signal.addEventListener('abort', () => void run.answer(''));
  }
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 2);
  a.abort();
  b.abort();
});

test('a failed second pass retires the supervisor without retrying', async () => {
  const request = new AbortController();
  const run = helper();
  const first = scroll(request.signal);
  await run.started;
  run.reply(COMPLETE);
  await first;
  const second = failureOf(scroll(request.signal));
  await new Promise((resolve) => setImmediate(resolve));
  run.reply({ ok: false, delivery: 'unconfirmed', reason: 'input-lost' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.inputEnded(), true);
  await run.answer('');
  assert.equal((await second).details?.dispatched, 'unknown');
  const next = helper();
  const third = scroll(request.signal);
  await next.started;
  await next.answer(COMPLETE);
  await third;
  request.abort();
});

test('an idle supervisor closes its input without sending another plan', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = helper();
  const pass = scroll(new AbortController().signal);
  await run.started;
  run.reply(COMPLETE);
  await pass;
  await vi.advanceTimersByTimeAsync(2500);
  assert.equal(run.inputEnded(), true);
  assert.equal(run.sent().trim().split('\n').length, 1);
  await run.answer('');
});

test('a supervisor that exited between passes is never reused', async () => {
  const request = new AbortController();
  const first = helper();
  const pass = scroll(request.signal);
  await first.started;
  first.reply(COMPLETE);
  await pass;
  first.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const next = helper();
  const second = scroll(request.signal);
  await next.started;
  await next.answer(COMPLETE);
  await second;
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 2);
  request.abort();
});

test('abort during a reused pass sends EOF and waits for cancellation', async () => {
  const request = new AbortController();
  const run = helper();
  const first = scroll(request.signal);
  await run.started;
  run.reply(COMPLETE);
  await first;
  const second = failureOf(scroll(request.signal));
  await new Promise((resolve) => setImmediate(resolve));
  request.abort();
  assert.equal(run.inputEnded(), true);
  await run.answer({ ok: false, delivery: 'cancelled', reason: 'stopped' });
  const error = await second;
  assert(isRequestCanceledError(error));
  assert.equal(error.details?.delivery, 'cancelled');
});

test('a tap after a scroll reuses the sender but only listens to the current request', async () => {
  const runtime = new AbortController();
  const first = new AbortController();
  const next = new AbortController();
  const run = helper();
  const pass = sendSimulatorContact({
    ...TAP,
    runtimeLifetime: runtime.signal,
    signal: first.signal,
    points: [
      { x: 10, y: 80, ms: 0 },
      { x: 10, y: 20, ms: 250 },
    ],
  });
  await run.started;
  run.reply(COMPLETE);
  await pass;
  const tap = sendSimulatorContact({
    ...TAP,
    runtimeLifetime: runtime.signal,
    signal: next.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  first.abort();
  assert.equal(run.inputEnded(), false);
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 1);
  assert.deepEqual(
    run
      .sent()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).points[0]),
    [
      [0, 10, 80],
      [0, 10, 20],
    ],
  );
  run.reply(COMPLETE);
  await tap;
  runtime.abort();
  assert.equal(run.inputEnded(), true);
  await run.answer('');
});

test.each([address(UDID.replace(/1$/, '2')), address(UDID, '/private/lease')])(
  'one runtime keeps independent warm senders for distinct simulator addresses %j',
  async (other) => {
    const runtime = new AbortController();
    const first = helper();
    const second = helper();
    const warmA = prewarmSimulatorInput(TAP.address, runtime.signal);
    await first.started;
    const warmB = prewarmSimulatorInput(other, runtime.signal);
    await second.started;
    for (const run of [first, second]) run.reply({ ok: true, delivery: 'none' });
    await Promise.all([warmA, warmB]);
    for (const [address, run] of [
      [TAP.address, first],
      [other, second],
      [TAP.address, first],
    ] as const) {
      const tap = sendSimulatorContact({ ...TAP, address, runtimeLifetime: runtime.signal });
      await new Promise((resolve) => setImmediate(resolve));
      run.reply(COMPLETE);
      await tap;
    }
    assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 2);
    assert.equal(first.sent().trim().split('\n').length, 3);
    assert.equal(second.sent().trim().split('\n').length, 2);
    runtime.abort();
    for (const run of [first, second]) {
      assert.equal(run.inputEnded(), true);
      await run.answer('');
    }
  },
);

test('overlapping contacts cannot take the same parked sender or consume each other’s reports', async () => {
  const runtime = new AbortController();
  const first = helper();
  const initial = scroll(runtime.signal);
  await first.started;
  first.reply(COMPLETE);
  await initial;
  const second = helper();
  const a = scroll(runtime.signal, 30);
  const b = scroll(runtime.signal, 40);
  await second.started;
  assert.equal(first.sent().trim().split('\n').length, 2);
  assert.equal(second.sent().trim().split('\n').length, 1);
  second.reply(COMPLETE);
  await b;
  const failed = failureOf(a, 2);
  await first.answer({ ok: false, delivery: 'none', reason: 'unavailable' });
  assert.equal((await failed).details?.reason, 'unavailable');
  runtime.abort();
  await second.answer('');
});

test('a different PID retires the idle sender before dispatch', async () => {
  const runtime = new AbortController();
  const first = helper();
  const tap = sendSimulatorContact({ ...TAP, runtimeLifetime: runtime.signal });
  await first.started;
  first.reply(COMPLETE);
  await tap;
  const second = helper();
  const again = sendSimulatorContact({ ...TAP, expectedPid: 43, runtimeLifetime: runtime.signal });
  await second.started;
  assert.equal(first.inputEnded(), true);
  await first.answer('');
  second.reply(COMPLETE);
  await again;
  runtime.abort();
  await second.answer('');
});

test('no coordinates are written until the sender is ready and the final check passes', async () => {
  const run = helper();
  const beforeDispatch = vi.fn(async () => {
    assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
  });
  const contact = sendSimulatorContact({ ...TAP, beforeDispatch });
  await run.started;
  assert.equal(beforeDispatch.mock.calls.length, 0);
  run.reply({ ok: true, delivery: 'none' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(beforeDispatch.mock.calls.length, 1);
  assert.equal(run.sent().trim().split('\n').length, 2);
  await run.answer(COMPLETE);
  await contact;
});
test('failed preparation cannot dispatch a contact', async () => {
  const run = helper();
  const beforeDispatch = vi.fn(async () => {});
  const result = failureOf(sendSimulatorContact({ ...TAP, beforeDispatch }));
  await run.started;
  await run.answer('');
  assert.equal((await result).details?.dispatched, 'no');
  assert.equal(beforeDispatch.mock.calls.length, 0);
  assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
});
test('a refused final hit check closes the prepared sender without writing a plan', async () => {
  const run = helper();
  const refused = new AppError('COMMAND_FAILED', 'changed receiver', { dispatched: 'no' });
  const result = failureOf(
    sendSimulatorContact({
      ...TAP,
      beforeDispatch: async () => {
        throw refused;
      },
    }),
  );
  await run.started;
  run.reply({ ok: true, delivery: 'none' });
  assert.equal(await result, refused);
  assert.equal(run.inputEnded(), true);
  assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
  run.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
});

test('a Return acknowledgement cannot confirm touch delivery', async () => {
  const run = helper();
  const result = failureOf(sendSimulatorContact(TAP));
  await run.started;
  await run.answer({ ok: true, delivery: 'sent' });
  assert.equal((await result).details?.dispatched, 'unknown');
});

test('open prepares no coordinates and the first verified plan binds the parked sender to its PID', async () => {
  const runtime = new AbortController();
  const run = helper();
  const warming = prewarmSimulatorInput(TAP.address, runtime.signal);
  await run.started;
  assert.equal(run.sent(), '{"prepare":true}\n');
  run.reply({ ok: true, delivery: 'none' });
  await warming;
  await prewarmSimulatorInput(TAP.address, runtime.signal);
  const tap = sendSimulatorContact({ ...TAP, runtimeLifetime: runtime.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.parse(run.sent().split('\n')[1]!).expectedPid, 42);
  run.reply(COMPLETE);
  await tap;
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 1);
  const second = helper();
  const again = sendSimulatorContact({ ...TAP, expectedPid: 43, runtimeLifetime: runtime.signal });
  await second.started;
  assert.equal(run.inputEnded(), true);
  await run.answer('');
  second.reply(COMPLETE);
  await again;
  runtime.abort();
  await second.answer('');
});

test('overlapping open and press share preparation and an aborted press sends nothing', async () => {
  const runtime = new AbortController();
  const request = new AbortController();
  const run = helper();
  const warming = prewarmSimulatorInput(TAP.address, runtime.signal);
  await run.started;
  const joining = prewarmSimulatorInput(TAP.address, runtime.signal);
  const canceled = failureOf(
    sendSimulatorContact({
      ...TAP,
      signal: request.signal,
      runtimeLifetime: runtime.signal,
    }),
  );
  const tap = sendSimulatorContact({ ...TAP, runtimeLifetime: runtime.signal });
  await new Promise((resolve) => setImmediate(resolve));
  request.abort();
  assert.equal((await canceled).details?.dispatched, 'no');
  assert.equal(run.sent(), '{"prepare":true}\n');
  run.reply({ ok: true, delivery: 'none' });
  await Promise.all([warming, joining]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.sent().trim().split('\n').length, 2);
  assert.equal(vi.mocked(runCmdBackground).mock.calls.length, 1);
  run.reply(COMPLETE);
  await tap;
  runtime.abort();
  await run.answer('');
});

test('a hand is serialized as one timed plan and never loses a finger between frames', async () => {
  const additional = [
    { x: 40, y: 20 },
    { x: 70, y: 20 },
    { x: 100, y: 20 },
    { x: 130, y: 20 },
  ];
  const points = TAP.points.map((p) => ({ ...p, additional }));
  for (const invalid of [
    { ...TAP, points: [points[0]!, TAP.points[1]!] },
    {
      ...TAP,
      points: points.map((p) => ({ ...p, additional: [...additional, { x: 160, y: 20 }] })),
    },
  ]) {
    const error = await failureOf(sendSimulatorContact(invalid), 0);
    assert.equal(error.details?.dispatched, 'no');
  }
  const run = helper();
  const contact = sendSimulatorContact({ ...TAP, points });
  await run.started;
  await run.answer(COMPLETE);
  await contact;
  assert.deepEqual(
    JSON.parse(run.sent()).points,
    [0, 50].map((ms) => [ms, 10, 20, 40, 20, 70, 20, 100, 20, 130, 20]),
  );
});

test('a request signal alone cannot park a scroll sender', async () => {
  const run = helper();
  const pass = sendSimulatorContact({
    ...TAP,
    signal: new AbortController().signal,
    points: [
      { x: 10, y: 80, ms: 0 },
      { x: 10, y: 20, ms: 250 },
    ],
  });
  await run.started;
  await run.answer(COMPLETE);
  await pass;
  assert.equal(run.inputEnded(), true);
});

test('abort during a stalled receiver check stops preparation without dispatch', async () => {
  const run = helper();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const result = failureOf(
    sendSimulatorContact({
      ...TAP,
      signal: controller.signal,
      beforeDispatch: async () => {
        started.resolve();
        await new Promise<void>(() => {});
      },
    }),
  );
  await run.started;
  run.reply({ ok: true, delivery: 'none' });
  await started.promise;
  controller.abort();
  const error = await result;
  assert(isRequestCanceledError(error));
  assert.equal(error.details?.dispatched, 'no');
  assert.equal(run.inputEnded(), true);
  assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
  run.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
});

test('a pending receiver check expires before the helper receives a plan', async () => {
  vi.useFakeTimers();
  const run = helper();
  const started = Promise.withResolvers<AbortSignal>();
  try {
    const result = failureOf(
      sendSimulatorContact({
        ...TAP,
        beforeDispatch: async (signal) => {
          started.resolve(signal);
          await new Promise<void>(() => {});
        },
      }),
    );
    await run.started;
    run.reply({ ok: true, delivery: 'none' });
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(100);
    const error = await result;
    assert.equal(signal.aborted, true);
    assert.equal(error.details?.reason, 'receiver-expired');
    assert.equal(error.details?.dispatched, 'no');
    assert.equal(run.inputEnded(), true);
    assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
  } finally {
    run.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
    vi.useRealTimers();
  }
});

test('a late gesture owner capture cannot send a plan after the supervisor deadline', async () => {
  vi.useFakeTimers();
  const run = helper();
  const pending = Promise.withResolvers<AbortSignal>();
  const options = { appBundleId: 'dev.example' };
  const viewport = { x: 0, y: 0, width: 390, height: 844 };
  const gestures = bindNativeGestures({ address: TAP.address }, async (_, signal) => {
    if (signal) {
      pending.resolve(signal);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return {
      backend: 'xctest',
      producer: 'simulator-ax-bridge',
      truncated: false,
      nodes: attachSnapshotViewportEvidence(
        [{ index: 0, pid: TAP.expectedPid, type: 'Application' }],
        { kind: 'reported', rect: viewport },
      ),
      foregroundOwnerApp: { bundleId: options.appBundleId },
      keyboard: { kind: 'absent', treeBound: true },
      comparisonIdentity: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        lineage: { generation: 'app-1' },
        presentationKey: {
          projection: 'raw',
          depth: null,
          scope: null,
          interactiveOnly: false,
          customActions: false,
        },
        residue: [],
      },
    };
  });
  try {
    await gestures.gestureViewport({ options });
    const result = failureOf(
      gestures.performGesturePlan({
        options,
        plan: buildGesturePlan(
          { intent: 'pan', origin: { x: 120, y: 300 }, delta: { x: 0, y: -100 }, durationMs: 300 },
          viewport,
          'ios',
        ),
      }),
    );
    await run.started;
    run.reply({ ok: true, delivery: 'none' });
    const signal = await pending.promise;
    await vi.advanceTimersByTimeAsync(150);
    const error = await result;
    assert.equal(signal.aborted, true);
    assert.equal(error.details?.reason, 'receiver-expired');
    assert.equal(error.details?.dispatched, 'no');
    assert.equal(run.sent().trim(), '{"prepare":true,"receiver":true}');
  } finally {
    run.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
  }
});

test('a refused field recheck never releases secure text to the prepared sender', async () => {
  const run = helper();
  const result = failureOf(
    sendSimulatorEdit(
      {
        ...TAP,
        beforeDispatch: async () => {
          throw new AppError('COMMAND_FAILED', 'changed', { dispatched: 'no' });
        },
      },
      { fill: { identifier: 'pin', secure: true }, text: 'private', delayMs: 0 },
    ),
  );
  await run.started;
  run.reply({ ok: true, delivery: 'none' });
  assert.equal((await result).details?.dispatched, 'no');
  assert.equal(run.sent().trim(), '{"prepare":true,"field":true}');
  run.exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
});

test('ambiguous clear is a specific refusal without secure helper diagnostics', async () => {
  const run = helper();
  const result = failureOf(
    sendSimulatorEdit(
      { ...TAP, beforeDispatch: async () => {} },
      { fill: { identifier: 'pin', secure: true }, text: '', delayMs: 0 },
    ),
  );
  await run.started;
  run.reply({ ok: true, delivery: 'none' });
  await new Promise((resolve) => setImmediate(resolve));
  await run.answer({
    ok: false,
    delivery: 'none',
    reason: 'clear-placeholder-ambiguous',
    message: 'private',
  });
  const error = await result;
  assert.equal(error.details?.reason, 'clear-placeholder-ambiguous');
  assert.equal(error.details?.dispatched, 'no');
  assert.doesNotMatch(error.message, /private/);
  assert.doesNotMatch(JSON.stringify([error.details, error.cause]), /private/);
  assert.equal(error.cause, undefined);
});
