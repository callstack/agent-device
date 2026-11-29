import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type {
  CloudSessionBinding,
  RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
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
  'refuse',
  'cancel',
  'deadline',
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
  committed: {},
  closing: {},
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

test('an allocation deadline reports connect_timeout at the allocation stage', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 1_000 });
  vi.advanceTimersByTime(1_000);
  expect(() => budget.assertOpen('allocation')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'connect_timeout', stage: 'allocation' }),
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

const SESSION_ID = '00000000-0000-4000-8000-000000000001';
const binding: CloudSessionBinding = {
  id: SESSION_ID,
  generation: 'generation-1',
  baseUrl: 'https://cloud.example',
  vendor: 'provider-a',
  transport: 'agent-device-daemon',
  deadlineAt: '2099-01-01T00:00:00.000Z',
};

function pendingRecord(readiness?: 1): CloudConnectionRecord {
  return {
    session: 'qa',
    generation: 'generation-1',
    phase: 'pending',
    origin: 'https://cloud.example',
    fingerprint: 'f',
    accountBinding: 'account-1',
    id: SESSION_ID,
    ...(readiness ? { readiness } : {}),
  };
}

function publishedState(overrides: Partial<RemoteConnectionState> = {}): RemoteConnectionState {
  return {
    version: 1,
    session: 'qa',
    remoteConfigPath: '/tmp/profile.json',
    remoteConfigHash: 'h',
    tenant: 'cloud',
    runId: 'run',
    platform: 'ios',
    cloudSession: binding,
    connectedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as RemoteConnectionState;
}

function location() {
  return { stateDir: mkdtempForTestSync('agent-device-hosted-readiness-'), session: 'qa' };
}

function mint(record: CloudConnectionRecord, extra: { leaseId?: string; resumed?: boolean } = {}) {
  const budget = startConnectBudget({ totalMs: 240_000 });
  const ready = mintReadyTarget(record, {
    binding,
    target: { platform: 'ios', id: 'SIM-1' },
    leaseId: extra.leaseId,
    budget,
    resumed: extra.resumed ?? false,
  });
  budget.dispose();
  return ready;
}

function savedReceipt(stateDir: string) {
  const file = path.join(stateDir, 'cloud-connections', 'receipts', `${SESSION_ID}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
}

test('a ready target commits its generation and saves a durable receipt when negotiated', () => {
  useFakeClock();
  const at = location();
  const record = pendingRecord(1);
  writeCloudConnection(at, record);
  const budget = startConnectBudget({ totalMs: 240_000 });
  vi.advanceTimersByTime(3_472);
  const ready = mintReadyTarget(record, {
    binding,
    target: { platform: 'ios', id: 'SIM-1' },
    budget,
    resumed: false,
  });
  budget.dispose();
  expect(ready.elapsedMs).toBe(3_472);
  publishCommittedConnection(at, ready, publishedState());
  expect(readCloudConnection(at)).toMatchObject({
    phase: 'committed',
    target: { platform: 'ios', id: 'SIM-1' },
  });
  expect(savedReceipt(at.stateDir)).toEqual({
    origin: 'https://cloud.example',
    id: SESSION_ID,
    key: 'generation-1',
    elapsedMs: 3_472,
    accountBinding: 'account-1',
  });
});

test('a broker without the readiness acknowledgement gets no receipt', () => {
  const at = location();
  const record = pendingRecord();
  writeCloudConnection(at, record);
  publishCommittedConnection(at, mint(record), publishedState());
  expect(readCloudConnection(at)?.phase).toBe('committed');
  expect(savedReceipt(at.stateDir)).toBeUndefined();
});

test('a resumed proof reports no elapsed time', () => {
  expect(mint(pendingRecord(1), { resumed: true }).elapsedMs).toBeNull();
});

test('a ready target cannot commit another generation or a record that already left pending', () => {
  const at = location();
  const record = pendingRecord(1);
  const ready = mint(record);
  expect(() => publishCommittedConnection(at, ready, publishedState())).toThrow(AppError);
  for (const replaced of [
    { ...record, generation: 'generation-2' },
    { ...record, phase: 'closing' as const },
  ]) {
    writeCloudConnection(at, replaced);
    expect(() => publishCommittedConnection(at, ready, publishedState())).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'cloud_connection_changed' }),
      }),
    );
    expect(readCloudConnection(at)).toEqual(replaced);
  }
});

test.each([
  { name: 'another lease', state: publishedState({ leaseId: 'other-lease' }) },
  {
    name: 'another route',
    state: publishedState({ cloudSession: { ...binding, transport: 'limrun' } }),
  },
  { name: 'another platform', state: publishedState({ platform: 'android' }) },
  { name: 'another session', state: publishedState({ cloudSession: { ...binding, id: 'other' } }) },
])('a proof does not commit a state that names $name', ({ state }) => {
  const at = location();
  const record = pendingRecord(1);
  writeCloudConnection(at, record);
  expect(() => publishCommittedConnection(at, mint(record), state)).toThrow(AppError);
  expect(readCloudConnection(at)?.phase).toBe('pending');
  expect(savedReceipt(at.stateDir)).toBeUndefined();
});

test('a structural copy of a ready target does not commit', () => {
  const at = location();
  const record = pendingRecord(1);
  writeCloudConnection(at, record);
  const forged = { ...mint(record) } as unknown as Parameters<typeof publishCommittedConnection>[1];
  expect(() => publishCommittedConnection(at, forged, publishedState())).toThrow(AppError);
  expect(readCloudConnection(at)?.phase).toBe('pending');
});

test('a commit keeps the fields the binding wrote and drops the staged candidate', () => {
  const at = location();
  const record = pendingRecord(1);
  writeCloudConnection(at, {
    ...record,
    hostedLeaseId: 'hosted-lease-1',
    staged: { binding, scope: { tenant: 'cloud', runId: 'run', leaseId: 'hosted-lease-1' } },
  });
  publishCommittedConnection(
    at,
    mint(record, { leaseId: 'hosted-lease-1' }),
    publishedState({ leaseId: 'hosted-lease-1' }),
  );
  const committed = readCloudConnection(at);
  expect(committed).toMatchObject({ phase: 'committed', hostedLeaseId: 'hosted-lease-1' });
  expect(committed?.staged).toBeUndefined();
  expect(committed?.target).toBeUndefined();
});

test('no ready target is minted after the budget ran out', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 1_000 });
  vi.advanceTimersByTime(1_000);
  expect(() =>
    mintReadyTarget(pendingRecord(1), {
      binding,
      target: { platform: 'ios', id: 'SIM-1' },
      budget,
      resumed: false,
    }),
  ).toThrow(
    expect.objectContaining({ details: expect.objectContaining({ reason: 'connect_timeout' }) }),
  );
  budget.dispose();
});
