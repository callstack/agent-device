import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { ScrollDirectionInput } from '@agent-device/contracts/scroll-runtime';
import { readSnapshotViewportSize } from '@agent-device/kernel/rect';
import { scrollOnSimulator } from './simulator-scroll.ts';

const baseline: SnapshotResult = {
  backend: 'xctest',
  nodes: [{ index: 0, type: 'Application', pid: 42 }],
  producer: 'simulator-ax-bridge',
  foregroundOwnerApp: { bundleId: 'org.example' },
  viewport: readSnapshotViewportSize({ width: 390, height: 844 }),
  keyboard: { kind: 'absent', treeBound: true },
};
const input: ScrollDirectionInput = {
  direction: 'down',
  target: { appBundleId: 'org.example' },
  options: { releaseBehavior: 'controlled' },
};
function setup(
  change: Partial<
    Pick<SnapshotResult, 'foregroundOwnerApp' | 'viewport' | 'keyboard' | 'truncated' | 'nodes'>
  > = {},
  command = input,
) {
  const controller = new AbortController();
  const calls: string[] = [];
  const run = () =>
    scrollOnSimulator(
      command,
      controller.signal,
      async () => {
        calls.push('capture');
        return { ...baseline, ...change };
      },
      async () => {
        calls.push('send');
      },
    );
  return { run, calls, controller };
}
for (const direction of ['down', 'up'] as const) {
  test('native ' + direction + ' uses one owner capture and a single contact', async () => {
    const { run, calls } = setup({}, { ...input, direction });
    const result = await run();
    assert.deepEqual(calls, ['capture', 'send']);
    assert.equal(result.pixels, 549);
    assert.equal(result.start?.y, direction === 'down' ? 675 : 169);
  });
}
test('docked keyboard keeps both endpoints above the keys', async () => {
  const { run, calls } = setup({
    keyboard: {
      kind: 'derived',
      derivation: 'docked-tree',
      treeBound: true,
      frame: { x: 0, y: 553, width: 390, height: 291 },
    },
  });
  const { report } = await run();
  assert.deepEqual(calls, ['capture', 'send']);
  assert.equal(report.keyboardAvoided, true);
  assert.equal(report.referenceHeight, 541);
});
const failures: Record<
  string,
  Partial<
    Pick<SnapshotResult, 'foregroundOwnerApp' | 'viewport' | 'keyboard' | 'truncated' | 'nodes'>
  >
> = {
  'changed app': { foregroundOwnerApp: { bundleId: 'org.other' } },
  'no process identity': { nodes: [] },
  'missing proof': { foregroundOwnerApp: null },
  'truncated tree': { truncated: true },
  'unknown keyboard': { keyboard: { kind: 'unmeasurable', reason: 'unobserved' } },
  'keyboard below screen': {
    keyboard: {
      kind: 'visible',
      treeBound: true,
      frame: { x: 0, y: 852, width: 390, height: 245 },
    },
  },
  'landscape with keyboard': {
    keyboard: {
      kind: 'visible',
      treeBound: true,
      frame: { x: 0, y: 210, width: 844, height: 180 },
    },
    viewport: readSnapshotViewportSize({ width: 844, height: 390 }),
  },
  'partial keyboard fact': { keyboard: { kind: 'visibility-only', visible: false } },
};
for (const [name, change] of Object.entries(failures)) {
  test(name + ' refuses before contact', async () => {
    const { run, calls } = setup(change);
    await assert.rejects(run(), { code: 'COMMAND_FAILED' });
    assert.deepEqual(calls, ['capture']);
  });
}
test('abort during capture prevents contact', async () => {
  const { run, calls, controller } = setup();
  const p = run();
  controller.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.deepEqual(calls, ['capture']);
});
test('refuse a covered start', async () => {
  const { run, calls } = setup(
    {},
    {
      ...input,
      options: { ...input.options, startOccluders: [{ x: 0, y: 640, width: 390, height: 150 }] },
    },
  );
  await assert.rejects(run(), { code: 'COMMAND_FAILED' });
  assert.deepEqual(calls, ['capture']);
});

test('never retries a contact after an uncertain dispatch', async () => {
  let contacts = 0;
  const err = new Error('transport disconnected');
  await assert.rejects(
    scrollOnSimulator(
      input,
      new AbortController().signal,
      async () => baseline,
      async () => {
        contacts++;
        throw err;
      },
    ),
    err,
  );
  assert.equal(contacts, 1);
});
test('a nested list constrains the contact to its own column and extent', async () => {
  const containerRect = { x: 5, y: 202, width: 150, height: 301 };
  const result = await scrollOnSimulator(
    { ...input, options: { ...input.options, containerRect } },
    new AbortController().signal,
    async () => baseline,
    async (points, pid) => {
      assert.equal(pid, 42);
      assert.equal(points.length, 2);
      for (const { x, y } of points) {
        assert.ok(x > 5 && x < 155);
        assert.ok(y > 202 && y < 503);
      }
      assert.equal(points[1]!.ms, 250);
    },
  );
  assert.ok(result.pixels! < 301);
});
test('a list below the keyboard cannot redirect the swipe elsewhere', async () => {
  const { run, calls } = setup(
    {
      keyboard: {
        kind: 'visible',
        treeBound: true,
        frame: { x: 0, y: 500, width: 390, height: 344 },
      },
    },
    {
      ...input,
      options: { ...input.options, containerRect: { x: 0, y: 550, width: 390, height: 200 } },
    },
  );
  await assert.rejects(run(), { code: 'COMMAND_FAILED' });
  assert.deepEqual(calls, ['capture']);
});
for (const [durationMs, travelMs] of [
  [0, 16],
  [16, 16],
  [400, 400],
  [1200, 1200],
  [10000, 10000],
] as const) {
  test('controlled scroll paces travel for ' + durationMs + ' ms with one contact', async () => {
    const contacts: number[][] = [];
    await scrollOnSimulator(
      { ...input, direction: 'up', options: { ...input.options, durationMs } },
      new AbortController().signal,
      async () => baseline,
      async (points) => {
        contacts.push(points.map((point) => point.ms));
      },
    );
    assert.deepEqual(contacts, [[0, travelMs]]);
  });
}

test('invalid durations fail before capture or contact', async () => {
  for (const durationMs of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 10001]) {
    const { run, calls } = setup({}, { ...input, options: { ...input.options, durationMs } });
    await assert.rejects(run(), { code: 'INVALID_ARGS' });
    assert.deepEqual(calls, []);
  }
});

test('explicit timing cannot convert an inertial request to a controlled scroll', async () => {
  const { run, calls } = setup(
    {},
    { ...input, options: { releaseBehavior: 'inertial', durationMs: 400 } },
  );
  await assert.rejects(run(), { code: 'COMMAND_FAILED' });
  assert.deepEqual(calls, []);
});

for (const direction of ['left', 'right'] as const) {
  test(
    'native ' + direction + ' keeps horizontal travel inside the rail above the keyboard',
    async () => {
      const containerRect = { x: 20, y: 185, width: 340, height: 80 };
      const contacts: number[] = [];
      await scrollOnSimulator(
        { ...input, direction, options: { ...input.options, containerRect } },
        new AbortController().signal,
        async () => ({
          ...baseline,
          keyboard: {
            kind: 'visible',
            treeBound: true,
            frame: { x: 0, y: 500, width: 390, height: 344 },
          },
        }),
        async ([start, end], pid) => {
          contacts.push(pid);
          assert.ok(start && end);
          assert.equal(start.y, end.y);
          assert.ok(start.y >= 185 && start.y < 265);
          assert.ok([start, end].every((point) => point.x >= 20 && point.x < 360));
          assert.ok((end.x - start.x) * (direction === 'left' ? 1 : -1) > 12);
        },
      );
      assert.deepEqual(contacts, [42]);
    },
  );
}
