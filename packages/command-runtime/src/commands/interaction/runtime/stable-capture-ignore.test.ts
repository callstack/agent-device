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
