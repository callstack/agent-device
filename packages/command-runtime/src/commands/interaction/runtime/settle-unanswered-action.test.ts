import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SettleObservation } from '@agent-device/contracts/interaction';
import { selector } from './selector-read-utils.ts';
import {
  createFakeClock,
  createSettleDevice,
  welcomeSnapshot,
} from './__tests__/settle-device-fixtures.ts';

/**
 * Settles a press on a screen that shows its answer from `answersAtMs` until `revertsAtMs` after it.
 * A capture reads the screen when it starts and takes `captureMs`. Times count from the press.
 * `labelAt` replaces the answer with a label per time, and `recoversFromMs` makes the captures from
 * that time on private-AX recoveries.
 */
async function settlePress(params: {
  quietMs?: number;
  captureMs?: number;
  answersAtMs?: number;
  revertsAtMs?: number;
  labelAt?: (atMs: number) => string;
  recoversFromMs?: number;
}): Promise<{ settle: SettleObservation; captureTimes: number[]; settledOn: string }> {
  const { quietMs = 500, captureMs = 0, answersAtMs = Infinity, revertsAtMs = Infinity } = params;
  const labelAt =
    params.labelAt ??
    ((atMs: number) => (atMs >= answersAtMs && atMs < revertsAtMs ? 'Next (1)' : 'Next'));
  const clock = createFakeClock();
  let pressedAtMs: number | undefined;
  let settledOn = '';
  const captureTimes: number[] = [];
  const device = createSettleDevice({
    stored: welcomeSnapshot(),
    clock,
    tap: async () => {
      pressedAtMs = clock.now();
      return { ok: true };
    },
    captureSnapshot: () => {
      const snapshot = welcomeSnapshot();
      if (pressedAtMs !== undefined) {
        const atMs = clock.now() - pressedAtMs;
        captureTimes.push(atMs);
        snapshot.nodes[1]!.label = labelAt(atMs);
        if (atMs >= (params.recoversFromMs ?? Infinity)) {
          snapshot.snapshotQuality = {
            state: 'recovered',
            backend: 'private-ax',
            reasonCode: 'budget',
            reason: 'tree backend was too slow',
          };
        }
      }
      settledOn = snapshot.nodes[1]!.label!;
      clock.advance(captureMs);
      return { snapshot };
    },
  });
  const { settle } = await device.interactions.press(selector('label=Home'), {
    session: 'default',
    settle: { quietMs, timeoutMs: 10_000 },
  });
  assert.equal(settle?.settled, true);
  return { settle, captureTimes, settledOn };
}

test('settle finds an answer that lands right after its first capture', async () => {
  const { settle, captureTimes, settledOn } = await settlePress({ answersAtMs: 50 });
  assert.deepEqual(captureTimes, [0, 100, 300, 602]);
  assert.equal(settle.waitedMs, 602);
  assert.equal(settledOn, 'Next (1)');
});

test('settle takes no early look at a screen that already answered', async () => {
  const { captureTimes } = await settlePress({ answersAtMs: 0 });
  assert.deepEqual(captureTimes, [0, 300, 502]);
});

test('the early look adds no time when the action changes nothing', async () => {
  const { settle, captureTimes } = await settlePress({});
  assert.deepEqual(captureTimes, [0, 100, 300, 502]);
  assert.equal(settle.waitedMs, 502);
});

test('the early look does not end a quiet window that it reaches', async () => {
  const { captureTimes } = await settlePress({ quietMs: 100 });
  assert.deepEqual(captureTimes, [0, 100, 102]);
});

test('a screen that returns to its old state keeps the regular capture times', async () => {
  const { captureTimes, settledOn } = await settlePress({ answersAtMs: 50, revertsAtMs: 200 });
  assert.deepEqual(captureTimes, [0, 100, 300, 600, 802]);
  assert.equal(settledOn, 'Next');
});

test('captures too slow for an early look settle on an answer that comes between them', async () => {
  const { captureTimes, settledOn } = await settlePress({ captureMs: 400, answersAtMs: 550 });
  assert.deepEqual(captureTimes, [0, 700, 1400]);
  assert.equal(settledOn, 'Next (1)');
});

test('captures too slow for an early look keep the regular captures when nothing changes', async () => {
  const { settle, captureTimes } = await settlePress({ captureMs: 200 });
  assert.deepEqual(captureTimes, [0, 500]);
  assert.equal(settle.waitedMs, 700);
});

test('an early look that recovers on private AX keeps the regular capture time', async () => {
  const { captureTimes, settledOn } = await settlePress({
    captureMs: 50,
    recoversFromMs: 100,
    labelAt: (atMs) => {
      if (atMs >= 770) return 'Final';
      return atMs >= 330 && atMs < 480 ? 'Loading' : 'Next';
    },
  });
  assert.equal(settledOn, 'Final');
  assert.deepEqual(captureTimes.slice(0, 3), [0, 150, 350]);
});
