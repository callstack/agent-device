import { beforeEach, expect, test, vi } from 'vitest';
import { attachSnapshotViewportEvidence } from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { nativeBack } from './back.ts';

const delay = vi.hoisted(() => vi.fn<(ms: number) => Promise<void>>());
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: delay,
}));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance'] });
  delay.mockReset().mockImplementation(async (ms) => {
    vi.advanceTimersByTime(ms);
  });
  return () => {
    vi.useRealTimers();
  };
});

const app = 'dev.example';
const signal = new AbortController().signal;
const bar = {
  index: 0,
  pid: 13,
  type: 'NavigationBar',
  identifier: 'Details',
  rect: { x: 0, y: 100, width: 390, height: 50 },
};
const button = {
  index: 1,
  pid: 13,
  parentIndex: 0,
  type: 'Button',
  identifier: 'BackButton',
  label: 'Inbox',
  role: 'UIAccessibilityBackButtonElement',
  hittable: true,
  rect: { x: 0, y: 100, width: 80, height: 50 },
};
const destination = { ...bar, identifier: 'Inbox' };

function snapshot(nodes: RawSnapshotNode[], generation = 'app-1'): SnapshotResult {
  return {
    backend: 'xctest',
    producer: 'simulator-ax-bridge',
    nodes: attachSnapshotViewportEvidence(nodes, {
      kind: 'reported',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    }),
    truncated: false,
    foregroundOwnerApp: { bundleId: app },
    comparisonIdentity: {
      producer: 'simulator-ax-bridge',
      intent: 'full',
      lineage: { generation },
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
}

test.each([150, 149])(
  'Back checks the destination for at least 150 ms after a transition (%i ms wait)',
  async (elapsed) => {
    const initial = snapshot([bar, button]);
    const capture = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(snapshot([bar, button, destination]))
      .mockResolvedValue(snapshot([destination]));
    const tap = vi.fn();
    delay.mockImplementation(async (ms) => {
      vi.advanceTimersByTime(ms === 150 && delay.mock.calls.length === 3 ? elapsed : ms);
    });
    await nativeBack(app, signal, capture, tap);
    expect(tap).toHaveBeenCalledExactlyOnceWith(initial, button, { x: 40, y: 125 });
    const waits = elapsed === 150 ? [50, 50, 150] : [50, 50, 150, 150];
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual(waits);
  },
);

test('Back requires one hittable system button in the current app navigation bar', async () => {
  const tap = vi.fn();
  for (const nodes of [
    [bar],
    [bar, button, button],
    [bar, button, { ...bar, type: 'Alert' }],
    [bar, { ...button, pid: 42 }],
    [bar, { ...button, hittable: false }],
    [bar, { ...button, parentIndex: 9 }],
    [bar, { ...button, role: 'UIButton' }],
  ]) {
    await expect(nativeBack(app, signal, async () => snapshot(nodes), tap)).rejects.toMatchObject({
      details: { reason: 'back_swipe_not_dispatched', dispatched: 'no' },
    });
  }
  expect(tap).not.toHaveBeenCalled();
});

test('a different process, an unreadable screen or a title change alone cannot confirm navigation', async () => {
  for (const after of [
    snapshot([destination], 'app-2'),
    snapshot([destination, button]),
    snapshot([bar, button]),
    null,
  ]) {
    const tap = vi.fn();
    const capture = vi.fn().mockResolvedValueOnce(snapshot([bar, button]));
    if (after) capture.mockResolvedValue(after);
    else capture.mockRejectedValue(new Error('gone'));
    await expect(nativeBack(app, signal, capture, tap)).rejects.toMatchObject({
      details: { reason: 'back_swipe_unverified', dispatched: 'unknown' },
    });
    expect(tap).toHaveBeenCalledOnce();
  }
});

test('failure to read the initial navigation bar sends no contact', async () => {
  const tap = vi.fn();
  await expect(
    nativeBack(app, signal, vi.fn().mockRejectedValue(new Error('offline')), tap),
  ).rejects.toMatchObject({ details: { dispatched: 'no' } });
  expect(tap).not.toHaveBeenCalled();
});

test('Back checks an unlabeled button against a stable title before tapping', async () => {
  const blank = { ...button, label: '' };
  const initial = snapshot([bar, blank]);
  const live = snapshot([bar, blank]);
  const capture = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(live)
    .mockResolvedValue(snapshot([destination, blank]));
  const tap = vi.fn();
  await nativeBack(app, signal, capture, tap);
  expect(tap).toHaveBeenCalledExactlyOnceWith(live, blank, { x: 40, y: 125 });
  const unstable = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(snapshot([destination, blank]));
  await expect(nativeBack(app, signal, unstable, tap)).rejects.toMatchObject({
    details: { reason: 'back_swipe_not_dispatched', dispatched: 'no' },
  });
  expect(tap).toHaveBeenCalledOnce();
});

test('a minimal Back label cannot distinguish a retitle from a pop', async () => {
  const minimal = { ...button, label: 'Back' };
  const capture = vi
    .fn()
    .mockResolvedValueOnce(snapshot([bar, minimal]))
    .mockResolvedValue(snapshot([destination, minimal]));
  await expect(nativeBack(app, signal, capture, vi.fn())).rejects.toMatchObject({
    details: {
      reason: 'back_swipe_unverified',
      barTitleBefore: 'Details',
      barTitleAfter: 'Inbox',
      dispatched: 'unknown',
    },
  });
});

test('a changed Back label can confirm a pop independently of the bar identifier', async () => {
  const capture = vi
    .fn()
    .mockResolvedValueOnce(snapshot([bar, button]))
    .mockResolvedValue(snapshot([bar, { ...button, label: 'Root' }]));
  await nativeBack(app, signal, capture, vi.fn());
  expect(capture).toHaveBeenCalledTimes(3);
});

test('cancellation after Back keeps delivery uncertain', async () => {
  const controller = new AbortController();
  const tap = vi.fn(async () => controller.abort());
  await expect(
    nativeBack(app, controller.signal, async () => snapshot([bar, button]), tap),
  ).rejects.toMatchObject({ details: { reason: 'request_canceled', dispatched: 'unknown' } });
  expect(tap).toHaveBeenCalledOnce();
});

test('the Back button disappearing at the root confirms navigation even with the same title', async () => {
  const capture = vi
    .fn()
    .mockResolvedValueOnce(snapshot([bar, button]))
    .mockResolvedValue(snapshot([bar]));
  await nativeBack(app, signal, capture, vi.fn());
  expect(capture).toHaveBeenCalledTimes(3);
});
