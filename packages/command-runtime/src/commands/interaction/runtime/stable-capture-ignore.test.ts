import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceBackend } from '@agent-device/contracts/backend';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { makeSnapshotState } from '@agent-device/capture-kit/snapshot-state-fixtures';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { AppError } from '@agent-device/kernel/errors';
import { createAgentDevice } from '../../../runtime.ts';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';
import { runStableCaptureLoop } from './stable-capture.ts';
import { withoutIgnoredSubtrees } from './stable-capture-signal.ts';

function tickingRuntime(
  buildNodes: (tick: number) => SnapshotNode[],
): ReturnType<typeof createAgentDevice> {
  let elapsedMs = 0;
  let tick = 0;
  return createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async () => {
        tick += 1;
        return {
          snapshot: makeSnapshotState(buildNodes(tick), {
            backend: 'xctest',
            createdAt: elapsedMs,
          }),
        };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock: {
      now: () => elapsedMs,
      sleep: async (ms) => {
        elapsedMs += ms;
      },
    },
  });
}

function countdownScreen(tick: number, statusLabel = 'Active Timer'): SnapshotNode[] {
  const secondsLeft = 59 - tick;
  return [
    {
      ref: 'e1',
      index: 0,
      type: 'Application',
      label: 'Demo',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    },
    {
      ref: 'e2',
      index: 1,
      parentIndex: 0,
      type: 'StaticText',
      identifier: 'session_status',
      label: statusLabel,
      rect: { x: 20, y: 120, width: 200, height: 24 },
    },
    {
      ref: 'e3',
      index: 2,
      parentIndex: 0,
      type: 'StaticText',
      identifier: 'countdown_pill',
      label: `04:${String(secondsLeft).padStart(2, '0')} left`,
      rect: { x: 20, y: 160, width: 120, height: 32 },
    },
    {
      ref: 'e4',
      index: 3,
      parentIndex: 0,
      type: 'Button',
      identifier: 'pause_btn',
      label: 'Pause',
      hittable: true,
      rect: { x: 20, y: 220, width: 120, height: 44 },
    },
  ];
}

test('without ignoreSelector, a ticking countdown node prevents settling until timeout', async () => {
  const runtime = tickingRuntime((tick) => countdownScreen(tick));

  const outcome = await runStableCaptureLoop(
    runtime,
    { session: 'default' },
    { quietMs: 100, timeoutMs: 500 },
  );

  assert.equal(outcome.settled, false);
  assert.ok(outcome.captures >= 2);
});

test('ignoreSelector excludes a ticking node so the screen settles while keeping the full capture', async () => {
  const runtime = tickingRuntime((tick) => countdownScreen(tick));

  const outcome = await runStableCaptureLoop(
    runtime,
    { session: 'default' },
    { quietMs: 100, timeoutMs: 500, ignoreSelector: 'id="countdown_pill"' },
  );

  assert.equal(outcome.settled, true);
  assert.equal(outcome.captures, 2);
  assert.equal(
    outcome.lastCapture?.snapshot.nodes.some((node) => node.identifier === 'countdown_pill'),
    true,
  );
});

test('ignoreSelector excludes descendants of matched containers and supports || alternatives', async () => {
  const runtime = tickingRuntime((tick) => [
    {
      ref: 'e1',
      index: 0,
      type: 'Application',
      label: 'Demo',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    },
    {
      ref: 'e2',
      index: 1,
      parentIndex: 0,
      type: 'Other',
      identifier: 'timer_card',
      rect: { x: 20, y: 100, width: 200, height: 60 },
    },
    {
      ref: 'e3',
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      label: `00:${String(tick).padStart(2, '0')}`,
      rect: { x: 30, y: 110, width: 80, height: 24 },
    },
    {
      ref: 'e4',
      index: 3,
      parentIndex: 0,
      type: 'StaticText',
      identifier: 'live_badge',
      label: tick % 2 === 0 ? 'Updating…' : 'Syncing…',
      rect: { x: 240, y: 110, width: 90, height: 24 },
    },
  ]);

  const outcome = await runStableCaptureLoop(
    runtime,
    { session: 'default' },
    { quietMs: 100, timeoutMs: 500, ignoreSelector: 'id="timer_card" || id="live_badge"' },
  );

  assert.equal(outcome.settled, true);
  assert.equal(outcome.captures, 2);
});

test('non-ignored node changes still prevent settling until they stabilize', async () => {
  const runtime = tickingRuntime((tick) =>
    countdownScreen(tick, tick < 3 ? `Loading step ${tick}` : 'Ready'),
  );

  const outcome = await runStableCaptureLoop(
    runtime,
    { session: 'default' },
    { quietMs: 100, timeoutMs: 1_000, ignoreSelector: 'id="countdown_pill"' },
  );

  assert.equal(outcome.settled, true);
  // Capture 1 & 2 saw changing non-ignored status; capture 3 saw "Ready" and capture 4 confirmed it.
  assert.equal(outcome.captures, 4);
  assert.equal(
    outcome.lastCapture?.snapshot.nodes.find((node) => node.identifier === 'session_status')?.label,
    'Ready',
  );
});

test('invalid ignoreSelector is rejected with INVALID_ARGS', async () => {
  const runtime = tickingRuntime((tick) => countdownScreen(tick));

  await assert.rejects(
    runStableCaptureLoop(
      runtime,
      { session: 'default' },
      { quietMs: 100, timeoutMs: 500, ignoreSelector: 'bogus="nope"' },
    ),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGS',
  );
});

test('ignored chrome marker still suppresses its surviving descendants in broad-transition comparison', async () => {
  const screenWithAssistant = (chipPrefix: string): SnapshotNode[] => [
    ...countdownScreen(0, 'Ready').slice(0, 2),
    {
      ref: 'e3',
      index: 2,
      parentIndex: 0,
      type: 'Other',
      role: 'TUISystemInputAssistantView',
      identifier: 'volatile_assistant_host',
      rect: { x: 0, y: 500, width: 390, height: 44 },
    },
    ...Array.from({ length: 4 }, (_, offset) => ({
      ref: `e${offset + 4}`,
      index: offset + 3,
      parentIndex: 2,
      type: 'StaticText',
      label: `${chipPrefix} ${offset + 1}`,
      rect: { x: 10 + offset * 90, y: 506, width: 80, height: 32 },
    })),
  ];

  const outcome = await runStableCaptureLoop(
    tickingRuntime(() => screenWithAssistant('After')),
    { session: 'default' },
    {
      quietMs: 100,
      timeoutMs: 3_000,
      ignoreSelector: 'id="volatile_assistant_host"',
      broadTransitionBaseline: { nodes: screenWithAssistant('Before') },
    },
  );
  assert.equal(outcome.settled, true);
  assert.ok(outcome.waitedMs < 500, `triggered broad-transition floor: ${outcome.waitedMs}ms`);
});

test('withoutIgnoredSubtrees memoizes ancestor lookups on deep trees and guards parent cycles', () => {
  const depth = 512;
  let parentReads = 0;
  const deepNodes: SnapshotNode[] = Array.from({ length: depth }, (_, index) => {
    const node: SnapshotNode = { index, type: 'Other' };
    if (index > 0) {
      Object.defineProperty(node, 'parentIndex', {
        enumerable: true,
        get: () => ((parentReads += 1), index - 1),
      });
    }
    return node;
  });
  deepNodes.push({ index: depth, type: 'StaticText', identifier: 'ignored_leaf' });

  const isLeaf = (node: SnapshotNode) => node.identifier === 'ignored_leaf';
  assert.equal(withoutIgnoredSubtrees(deepNodes, isLeaf).length, depth);
  assert.ok(parentReads <= depth * 3, `expected linear traversal, observed ${parentReads} reads`);

  const cyclic: SnapshotNode[] = [
    { index: 0, parentIndex: 1, type: 'Other' },
    { index: 1, parentIndex: 0, type: 'Other' },
    { index: 2, type: 'StaticText', identifier: 'ignored_leaf' },
  ];
  assert.deepEqual(
    withoutIgnoredSubtrees(cyclic, isLeaf).map((node) => node.index),
    [0, 1],
  );
});
