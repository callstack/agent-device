import { afterEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { AppError } from '@agent-device/kernel/errors';
import {
  exitCodeForFailure,
  mintReadyTarget,
  publishCommittedConnection,
  startConnectBudget,
  startHostedConnectionMachine,
  type HostedConnectionEvent,
  type HostedConnectionPhase,
} from './hosted-readiness.ts';
import {
  readCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
} from './cloud-connection-record.ts';

afterEach(() => {
  vi.useRealTimers();
});

const PHASES: HostedConnectionPhase[] = ['absent', 'pending', 'bound', 'committed', 'closing'];
const EVENTS: HostedConnectionEvent[] = [
  'reserve',
  'bind',
  'commit',
  'revalidate',
  'refuse',
  'cancel',
  'deadline',
  'disconnect',
  'expire',
  'released',
];

// The ADR 0040 table for one CLI connection generation, written out independently of the owner.
const EXPECTED: Record<HostedConnectionPhase, Partial<Record<HostedConnectionEvent, string>>> = {
  absent: { reserve: 'pending' },
  pending: {
    reserve: 'pending',
    bind: 'bound',
    refuse: 'closing',
    cancel: 'closing',
    deadline: 'closing',
  },
  bound: { commit: 'committed', refuse: 'closing', cancel: 'closing', deadline: 'closing' },
  committed: { revalidate: 'committed', disconnect: 'closing', expire: 'closing' },
  closing: { released: 'absent' },
};

test.each(PHASES.flatMap((phase) => EVENTS.map((event) => ({ phase, event }))))(
  'the $phase phase answers $event as the table says',
  ({ phase, event }) => {
    const machine = startHostedConnectionMachine('generation-1', phase);
    const expected = EXPECTED[phase][event];
    if (expected === undefined) {
      expect(() => machine.send(event)).toThrow(AppError);
      expect(machine.phase).toBe(phase);
    } else {
      expect(machine.send(event)).toBe(expected);
      expect(machine.phase).toBe(expected);
    }
  },
);

test('a pending generation can commit only through bound', () => {
  const machine = startHostedConnectionMachine('generation-1', 'pending');
  expect(() => machine.send('commit')).toThrow(AppError);
  machine.send('bind');
  expect(machine.send('commit')).toBe('committed');
});

function useFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
}

test('the budget aborts its signal at the deadline and reports connect_timeout with the stage', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 240_000 });
  vi.advanceTimersByTime(239_999);
  expect(budget.signal.aborted).toBe(false);
  expect(() => budget.assertOpen('probe')).not.toThrow();
  vi.advanceTimersByTime(1);
  expect(budget.signal.aborted).toBe(true);
  expect(budget.stopError('probe')?.details).toMatchObject({
    reason: 'connect_timeout',
    stage: 'probe',
    budgetMs: 240_000,
  });
  budget.dispose();
});

test('an allocation deadline keeps the published allocation timeout reason', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 1_000 });
  vi.advanceTimersByTime(1_000);
  expect(() => budget.assertOpen('allocation', 'cloud_session_connect_timeout')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({
        reason: 'cloud_session_connect_timeout',
        stage: 'allocation',
      }),
    }),
  );
  budget.dispose();
});

test('a cancelled budget reports connect_cancelled and exits with 130', () => {
  useFakeClock();
  const interrupt = new AbortController();
  const budget = startConnectBudget({ totalMs: 240_000, cancel: interrupt.signal });
  interrupt.abort();
  const error = budget.stopError('lease');
  expect(error?.details).toMatchObject({ reason: 'connect_cancelled', stage: 'lease' });
  expect(exitCodeForFailure(error!)).toBe(130);
  expect(exitCodeForFailure(budget.stopError('lease', undefined, 'connect_timeout')!)).toBe(130);
  budget.dispose();
});

test('a deadline failure exits with 1, like every other handled failure', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 10 });
  vi.advanceTimersByTime(10);
  expect(exitCodeForFailure(budget.stopError('probe')!)).toBe(1);
  budget.dispose();
});

test('limitTo only shortens the total budget', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 300_000 });
  budget.limitTo(400_000);
  expect(budget.remainingMs()).toBe(300_000);
  vi.advanceTimersByTime(100_000);
  budget.limitTo(240_000);
  expect(budget.remainingMs()).toBe(140_000);
  vi.advanceTimersByTime(140_000);
  expect(budget.signal.aborted).toBe(true);
  budget.dispose();
});

test('a total already spent aborts as soon as it is shortened', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 300_000 });
  vi.advanceTimersByTime(250_000);
  budget.limitTo(240_000);
  expect(budget.signal.aborted).toBe(true);
  expect(budget.stopError('allocation')?.details?.reason).toBe('connect_timeout');
  budget.dispose();
});

function pendingRecord(readiness?: 1): CloudConnectionRecord {
  return {
    session: 'qa',
    generation: 'generation-1',
    phase: 'pending',
    origin: 'https://cloud.example',
    fingerprint: 'f',
    id: '00000000-0000-4000-8000-000000000001',
    ...(readiness ? { readiness } : {}),
  };
}

function location() {
  return { stateDir: mkdtempForTestSync('agent-device-hosted-readiness-'), session: 'qa' };
}

test('a ready target commits its generation and saves the receipt when readiness was negotiated', () => {
  useFakeClock();
  const at = location();
  const record = pendingRecord(1);
  const budget = startConnectBudget({ totalMs: 240_000 });
  vi.advanceTimersByTime(3_472);
  const ready = mintReadyTarget(record, {
    target: { platform: 'ios', id: 'SIM-1' },
    budget,
    resumed: false,
  });
  expect(ready.elapsedMs).toBe(3_472);
  writeCloudConnection(at, record);
  publishCommittedConnection(at, ready);
  expect(readCloudConnection(at)).toMatchObject({
    phase: 'committed',
    receipt: { elapsedMs: 3_472 },
  });
  budget.dispose();
});

test('a broker without the readiness acknowledgement gets no receipt', () => {
  const at = location();
  const record = pendingRecord();
  const budget = startConnectBudget({ totalMs: 240_000 });
  const ready = mintReadyTarget(record, {
    target: { platform: 'android', id: 'emulator-5554' },
    budget,
    resumed: false,
  });
  writeCloudConnection(at, record);
  publishCommittedConnection(at, ready);
  const committed = readCloudConnection(at);
  expect(committed?.phase).toBe('committed');
  expect(committed?.receipt).toBeUndefined();
  budget.dispose();
});

test('a resumed proof reports no elapsed time', () => {
  const record = pendingRecord(1);
  const budget = startConnectBudget({ totalMs: 240_000 });
  expect(
    mintReadyTarget(record, { target: { platform: 'ios', id: 'SIM-1' }, budget, resumed: true })
      .elapsedMs,
  ).toBeNull();
  budget.dispose();
});

test('a ready target cannot commit another generation or a record that already left pending', () => {
  const at = location();
  const record = pendingRecord(1);
  const budget = startConnectBudget({ totalMs: 240_000 });
  const ready = mintReadyTarget(record, {
    target: { platform: 'ios', id: 'SIM-1' },
    budget,
    resumed: false,
  });
  expect(() => publishCommittedConnection(at, ready)).toThrow(AppError);
  for (const replaced of [
    { ...record, generation: 'generation-2' },
    { ...record, phase: 'closing' as const },
  ]) {
    writeCloudConnection(at, replaced);
    expect(() => publishCommittedConnection(at, ready)).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'cloud_connection_changed' }),
      }),
    );
    expect(readCloudConnection(at)).toEqual(replaced);
  }
  budget.dispose();
});

test('a commit keeps the fields the binding wrote after the generation was staged', () => {
  const at = location();
  const record = pendingRecord(1);
  const budget = startConnectBudget({ totalMs: 240_000 });
  const ready = mintReadyTarget(record, {
    target: { platform: 'ios', id: 'SIM-1' },
    budget,
    resumed: false,
  });
  writeCloudConnection(at, { ...record, hostedLeaseId: 'hosted-lease-1' });
  publishCommittedConnection(at, ready);
  expect(readCloudConnection(at)).toMatchObject({
    phase: 'committed',
    hostedLeaseId: 'hosted-lease-1',
  });
  budget.dispose();
});

test('no ready target is minted after the budget ran out', () => {
  useFakeClock();
  const record = pendingRecord(1);
  const budget = startConnectBudget({ totalMs: 1_000 });
  vi.advanceTimersByTime(1_000);
  expect(() =>
    mintReadyTarget(record, { target: { platform: 'ios', id: 'SIM-1' }, budget, resumed: false }),
  ).toThrow(
    expect.objectContaining({ details: expect.objectContaining({ reason: 'connect_timeout' }) }),
  );
  budget.dispose();
});
