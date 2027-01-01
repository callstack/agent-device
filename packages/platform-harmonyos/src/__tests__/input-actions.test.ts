import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import { buildScrollGesturePlan } from '@agent-device/contracts/scroll-gesture';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { Rect } from '@agent-device/kernel/snapshot';
import { createHarmonyHdcRunnerStub } from '../toolbox.fixtures.ts';

const { sleep, readHarmonyGestureViewport, invalidateHarmonyGestureViewport } = vi.hoisted(() => ({
  sleep: vi.fn(
    async (_milliseconds: number, _value?: unknown, _options?: { signal?: AbortSignal }) =>
      undefined,
  ),
  readHarmonyGestureViewport: vi.fn(),
  invalidateHarmonyGestureViewport: vi.fn(),
}));

// The one timer this family owns paces one HDC write after another. It is the plain Node timer rather
// than the host-kit retry scope's, whose module the plugin would bundle with its own diagnostic store,
// so the suite stands it in here.
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));
vi.mock('../snapshot.ts', () => ({
  readHarmonyGestureViewport,
  invalidateHarmonyGestureViewport,
}));

import {
  appSwitcherHarmony,
  backHarmony,
  doubleClickHarmony,
  fillHarmony,
  homeHarmony,
  longPressHarmony,
  performHarmonyGesture,
  pressHarmony,
  pressHarmonyKeyboardKey,
  scrollHarmony,
  setHarmonyOrientation,
  typeHarmony,
} from '../input-actions.ts';

const DEVICE: DeviceInfo = {
  platform: 'harmonyos',
  id: 'harmony-1',
  name: 'HarmonyOS test device',
  kind: 'device',
  target: 'mobile',
  booted: true,
};

let hdc: ReturnType<typeof createHarmonyHdcRunnerStub>;

beforeEach(() => {
  hdc = createHarmonyHdcRunnerStub();
  sleep.mockReset();
  readHarmonyGestureViewport.mockReset();
  invalidateHarmonyGestureViewport.mockReset();
});

/** The shell words of every HDC call the module made. */
function shellWords(): readonly (readonly unknown[])[] {
  return hdc.calls.map((call) => call.args);
}

test('HarmonyOS input primitives use the documented uiInput command names', async () => {
  await pressHarmony(hdc, DEVICE, 10, 20);
  await doubleClickHarmony(hdc, DEVICE, 11, 21);
  await longPressHarmony(hdc, DEVICE, 12, 22);
  await typeHarmony(hdc, DEVICE, 'hello');
  await fillHarmony(hdc, DEVICE, 13, 23, 'world');
  await backHarmony(hdc, DEVICE);
  await homeHarmony(hdc, DEVICE);
  await appSwitcherHarmony(hdc, DEVICE);
  await pressHarmonyKeyboardKey(hdc, DEVICE, 'Enter');

  assert.deepEqual(shellWords(), [
    ['uitest', 'uiInput', 'click', 10, 20],
    ['uitest', 'uiInput', 'doubleClick', 11, 21],
    ['uitest', 'uiInput', 'longClick', 12, 22],
    ['uitest', 'uiInput', 'text', 'hello'],
    ['uitest', 'uiInput', 'inputText', 13, 23, 'world'],
    ['uitest', 'uiInput', 'keyEvent', 'Back'],
    ['uitest', 'uiInput', 'keyEvent', 'Home'],
    ['uitest', 'uiInput', 'keyEvent', 'Recent'],
    ['uitest', 'uiInput', 'keyEvent', 2054],
  ]);
  // Every call went to the one device this interactor was created for.
  assert.deepEqual([...new Set(hdc.calls.map((call) => call.target))], ['harmony-1']);
  assert.deepEqual(sleep.mock.calls, []);
  assert.deepEqual(invalidateHarmonyGestureViewport.mock.calls, [[DEVICE], [DEVICE], [DEVICE]]);
});

test('HarmonyOS typeHarmony and fillHarmony pace characters when delayMs is positive', async () => {
  const events: unknown[] = [];
  const originalRunShell = hdc.runShell;
  hdc.runShell = async (device, words, options) => {
    events.push([...words]);
    return await originalRunShell(device, words, options);
  };
  sleep.mockImplementation(async (ms) => {
    events.push(['sleep', ms]);
  });

  await typeHarmony(hdc, DEVICE, 'a😀b', 25);
  await fillHarmony(hdc, DEVICE, 13, 23, 'xy', 50);

  assert.deepEqual(events, [
    ['uitest', 'uiInput', 'text', 'a'],
    ['sleep', 25],
    ['uitest', 'uiInput', 'text', '😀'],
    ['sleep', 25],
    ['uitest', 'uiInput', 'text', 'b'],
    ['uitest', 'uiInput', 'inputText', 13, 23, 'x'],
    ['sleep', 50],
    ['uitest', 'uiInput', 'text', 'y'],
  ]);
});

test('HarmonyOS typeHarmony and fillHarmony skip sleeping for single-character text', async () => {
  await typeHarmony(hdc, DEVICE, 'a', 25);
  await fillHarmony(hdc, DEVICE, 13, 23, 'z', 50);

  assert.deepEqual(shellWords(), [
    ['uitest', 'uiInput', 'text', 'a'],
    ['uitest', 'uiInput', 'inputText', 13, 23, 'z'],
  ]);
  assert.deepEqual(sleep.mock.calls, []);
});

test('HarmonyOS typeHarmony stops pacing when the request signal aborts between characters', async () => {
  const controller = new AbortController();
  sleep.mockImplementation(async (_ms, _value, options) => {
    assert.equal(options?.signal, controller.signal);
    controller.abort(new AppError('COMMAND_FAILED', 'request canceled', { dispatched: 'no' }));
    throw Object.assign(
      new Error('The operation was aborted', { cause: options?.signal?.reason }),
      { name: 'AbortError', code: 'ABORT_ERR' },
    );
  });

  await assert.rejects(
    () => typeHarmony(hdc, DEVICE, 'abc', 25, controller.signal),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 1);
      return true;
    },
  );
  assert.deepEqual(shellWords(), [['uitest', 'uiInput', 'text', 'a']]);
  assert.equal(hdc.calls[0]?.options.signal, controller.signal);
});

test('HarmonyOS typeHarmony discloses partial dispatch when a later character fails', async () => {
  const originalRunShell = hdc.runShell;
  let count = 0;
  hdc.runShell = async (device, words, options) => {
    count += 1;
    if (count === 2) {
      throw new AppError('COMMAND_FAILED', 'hdc failed', { dispatched: 'no' });
    }
    return await originalRunShell(device, words, options);
  };

  await assert.rejects(
    () => typeHarmony(hdc, DEVICE, 'ab', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 1);
      return true;
    },
  );
});

test('HarmonyOS scroll derives a viewport-aware swipe plan', async () => {
  readHarmonyGestureViewport.mockResolvedValue({ x: 0, y: 0, width: 100, height: 200 });

  const plan = await scrollHarmony(hdc, DEVICE, 'down', { amount: 0.5, durationMs: 456 });

  assert.equal(plan.direction, 'down');
  assert.deepEqual(hdc.calls[0]?.args, [
    'uitest',
    'uiInput',
    'swipe',
    plan.x1,
    plan.y1,
    plan.x2,
    plan.y2,
    219,
  ]);
});

test('HarmonyOS scroll converts the requested duration to a uiInput swipe velocity', async () => {
  readHarmonyGestureViewport.mockResolvedValue({ x: 0, y: 0, width: 402, height: 874 });

  for (const durationMs of [2_000, 500, 0, 10_000]) {
    await scrollHarmony(hdc, DEVICE, 'down', { pixels: 600, durationMs });
  }

  assert.deepEqual(
    hdc.calls.map((call) => call.args.at(-1)),
    [300, 1_200, 40_000, 200],
  );
});

test('HarmonyOS scroll keeps its default velocity without a requested duration', async () => {
  readHarmonyGestureViewport.mockResolvedValue({ x: 0, y: 0, width: 402, height: 874 });

  await scrollHarmony(hdc, DEVICE, 'down', { pixels: 600 });

  assert.equal(hdc.calls[0]?.args.at(-1), 300);
});

const PHONE = { x: 0, y: 0, width: 402, height: 874 };
/** Inset under a navigation bar and above a footer, shorter than a 0.75 swipe. */
const INSET_LIST: Rect = { x: 18, y: 178, width: 366, height: 500 };
/** The same list shifted into an application window that is not at the screen origin. */
const OFFSET_WINDOW = { x: 40, y: 80, width: 402, height: 874 };

function strictlyInside(point: { x: number; y: number }, rect: Rect): boolean {
  return (
    point.x > rect.x &&
    point.x < rect.x + rect.width &&
    point.y > rect.y &&
    point.y < rect.y + rect.height
  );
}

function dispatchedSwipe(callIndex?: number): { x1: number; y1: number; x2: number; y2: number } {
  const calls = hdc.calls;
  const call = calls[callIndex ?? calls.length - 1];
  const args = call?.args ?? [];
  return {
    x1: Number(args[3]),
    y1: Number(args[4]),
    x2: Number(args[5]),
    y2: Number(args[6]),
  };
}

test('HarmonyOS scroll keeps an inset list swipe inside the container and reports the shortened span', async () => {
  readHarmonyGestureViewport.mockResolvedValue(PHONE);
  const unclamped = await scrollHarmony(hdc, DEVICE, 'down', { amount: 0.75 });
  const outside = dispatchedSwipe(0);
  const result = await scrollHarmony(hdc, DEVICE, 'down', {
    amount: 0.75,
    containerRect: INSET_LIST,
  });
  const swipe = dispatchedSwipe(1);

  assert.equal(
    strictlyInside({ x: outside.x1, y: outside.y1 }, INSET_LIST) &&
      strictlyInside({ x: outside.x2, y: outside.y2 }, INSET_LIST),
    false,
    'the fixture must leave the list',
  );
  assert.ok(strictlyInside({ x: swipe.x1, y: swipe.y1 }, INSET_LIST), JSON.stringify(swipe));
  assert.ok(strictlyInside({ x: swipe.x2, y: swipe.y2 }, INSET_LIST), JSON.stringify(swipe));
  assert.deepEqual(swipe, { x1: result.x1, y1: result.y1, x2: result.x2, y2: result.y2 });
  assert.equal(result.pixels, Math.abs(Number(result.y2) - Number(result.y1)));
  assert.ok(Number(result.pixels) < Number(unclamped.pixels));
  assert.equal(result.requestedPixels, unclamped.pixels);
});

test('HarmonyOS scroll dispatches an offset-window swipe inside the absolute container', async () => {
  readHarmonyGestureViewport.mockResolvedValue(OFFSET_WINDOW);
  const list: Rect = {
    x: OFFSET_WINDOW.x + INSET_LIST.x,
    y: OFFSET_WINDOW.y + INSET_LIST.y,
    width: INSET_LIST.width,
    height: INSET_LIST.height,
  };
  const result = await scrollHarmony(hdc, DEVICE, 'up', { amount: 0.75, containerRect: list });
  const swipe = dispatchedSwipe();

  assert.ok(strictlyInside({ x: swipe.x1, y: swipe.y1 }, list), JSON.stringify(swipe));
  assert.ok(strictlyInside({ x: swipe.x2, y: swipe.y2 }, list), JSON.stringify(swipe));
  assert.deepEqual(swipe, { x1: result.x1, y1: result.y1, x2: result.x2, y2: result.y2 });
  assert.ok(Number(result.pixels) < Number(result.requestedPixels));
});

test('HarmonyOS scroll leaves a swipe that already fits its container unchanged', async () => {
  const fitting: Rect = { x: 18, y: 62, width: 366, height: 729 };
  readHarmonyGestureViewport.mockResolvedValue(PHONE);
  const unclamped = await scrollHarmony(hdc, DEVICE, 'down', { amount: 0.75 });
  const result = await scrollHarmony(hdc, DEVICE, 'down', { amount: 0.75, containerRect: fitting });

  assert.deepEqual(result, unclamped);
  assert.equal('requestedPixels' in result, false);
});

test('HarmonyOS scroll without a container keeps the unclamped swipe in screen coordinates', async () => {
  readHarmonyGestureViewport.mockResolvedValue(OFFSET_WINDOW);
  const plan = await scrollHarmony(hdc, DEVICE, 'down', { amount: 0.75 });
  const local = buildScrollGesturePlan({
    direction: 'down',
    amount: 0.75,
    referenceWidth: OFFSET_WINDOW.width,
    referenceHeight: OFFSET_WINDOW.height,
  });
  const swipe = dispatchedSwipe();

  assert.deepEqual(swipe, {
    x1: local.x1 + OFFSET_WINDOW.x,
    y1: local.y1 + OFFSET_WINDOW.y,
    x2: local.x2 + OFFSET_WINDOW.x,
    y2: local.y2 + OFFSET_WINDOW.y,
  });
  assert.deepEqual(swipe, { x1: plan.x1, y1: plan.y1, x2: plan.x2, y2: plan.y2 });
  assert.equal(plan.pixels, local.pixels);
  assert.equal('requestedPixels' in plan, false);
});

test('HarmonyOS gestures lower a single trajectory and reject multi-touch', async () => {
  const singlePlan: GesturePlan = {
    topology: 'single',
    intent: 'fling',
    executionProfile: 'timed-pan',
    durationMs: 500,
    viewport: { x: 0, y: 0, width: 100, height: 200 },
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 10, y: 20 } },
          { offsetMs: 500, point: { x: 90, y: 120 } },
        ],
      },
    ],
  };

  const result = await performHarmonyGesture(hdc, DEVICE, singlePlan);

  assert.deepEqual(result, {
    backend: 'harmonyos-hdc-uiinput',
    command: 'fling',
    velocity: 256,
    viewport: singlePlan.viewport,
  });
  assert.deepEqual(hdc.calls[0]?.args, ['uitest', 'uiInput', 'fling', 10, 20, 90, 120, 256]);
  await assert.rejects(
    () =>
      performHarmonyGesture(hdc, DEVICE, {
        ...singlePlan,
        topology: 'multi',
        intent: 'pinch',
        pointers: [singlePlan.pointers[0], { ...singlePlan.pointers[0], pointerId: 1 }],
      }),
    /does not support multi-touch/,
  );
});

test('HarmonyOS orientation is explicitly unsupported', async () => {
  await assert.rejects(
    () => setHarmonyOrientation(DEVICE, 'landscape-left'),
    /orientation control/,
  );
});
