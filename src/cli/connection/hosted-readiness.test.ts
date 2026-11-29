import { afterEach, expect, test, vi } from 'vitest';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import { AppError } from '@agent-device/kernel/errors';
import {
  exitCodeForFailure,
  mintReadyTarget,
  ReadyTarget,
  startConnectBudget,
} from './hosted-readiness.ts';
import type { CloudConnectionRecord } from './cloud-connection-record.ts';

afterEach(() => {
  vi.useRealTimers();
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

function pendingRecord(): CloudConnectionRecord {
  return {
    session: 'qa',
    generation: 'generation-1',
    phase: 'pending',
    origin: 'https://cloud.example',
    fingerprint: 'f',
    accountBinding: 'account-1',
    id: SESSION_ID,
  };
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

test('a resumed proof reports no elapsed time', () => {
  expect(mint(pendingRecord(), { resumed: true }).elapsedMs).toBeNull();
});

test('a proof is only minted for the generation and session it bound', () => {
  const budget = startConnectBudget({ totalMs: 240_000 });
  for (const other of [
    { ...binding, id: 'other' },
    { ...binding, generation: 'other' },
  ]) {
    expect(() =>
      mintReadyTarget(pendingRecord(), {
        binding: other,
        target: { platform: 'ios', id: 'SIM-1' },
        budget,
        resumed: false,
      }),
    ).toThrow(AppError);
  }
  budget.dispose();
});

test('only the owner module constructs a ready target', () => {
  const minted = mint(pendingRecord());
  expect(ReadyTarget.isMinted(minted)).toBe(true);
  const copy = Object.create(ReadyTarget.prototype) as ReadyTarget;
  expect(ReadyTarget.isMinted(copy)).toBe(false);
  expect(() => Reflect.construct(ReadyTarget, [Symbol('ready target'), {}])).toThrow(AppError);
});

test('no ready target is minted after the budget ran out', () => {
  useFakeClock();
  const budget = startConnectBudget({ totalMs: 1_000 });
  vi.advanceTimersByTime(1_000);
  expect(() =>
    mintReadyTarget(pendingRecord(), {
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
