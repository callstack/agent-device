import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import {
  notePageSourceRead,
  noteSelectPressed,
  waitUntilPageSourceReadable,
} from '../read-after-select.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

async function msUntilReadable(deviceId: string): Promise<number> {
  const startedAt = Date.now();
  const waiting = waitUntilPageSourceReadable(deviceId);
  await vi.runAllTimersAsync();
  await waiting;
  return Date.now() - startedAt;
}

test('a Select sent soon after a read holds the next read until a second after the press is released', async () => {
  notePageSourceRead('read-then-select');
  vi.advanceTimersByTime(600);
  noteSelectPressed('read-then-select', { sentAt: Date.now() - 400, releasedAt: Date.now() });
  vi.advanceTimersByTime(100);

  assert.equal(await msUntilReadable('read-then-select'), 900);
  assert.equal(await msUntilReadable('read-then-select'), 0);
});

test('a Select long after the last read holds nothing', async () => {
  notePageSourceRead('quiet-select');
  vi.advanceTimersByTime(1_500);
  noteSelectPressed('quiet-select', { sentAt: Date.now(), releasedAt: Date.now() });

  assert.equal(await msUntilReadable('quiet-select'), 0);
});

test('a Select with no read before it holds nothing, and holds only its own device', async () => {
  noteSelectPressed('never-read', { sentAt: Date.now(), releasedAt: Date.now() });
  notePageSourceRead('other-device');
  noteSelectPressed('other-device', { sentAt: Date.now(), releasedAt: Date.now() });

  assert.equal(await msUntilReadable('never-read'), 0);
  assert.equal(await msUntilReadable('third-device'), 0);
});

test('a read aborted during its hold leaves the hold in place for the next read', async () => {
  notePageSourceRead('aborted-hold');
  noteSelectPressed('aborted-hold', { sentAt: Date.now(), releasedAt: Date.now() });
  const controller = new AbortController();
  const waiting = waitUntilPageSourceReadable('aborted-hold', controller.signal);
  vi.advanceTimersByTime(300);
  controller.abort();
  await vi.advanceTimersByTimeAsync(0);

  assert.equal(await msUntilReadable('aborted-hold'), 700);
});
