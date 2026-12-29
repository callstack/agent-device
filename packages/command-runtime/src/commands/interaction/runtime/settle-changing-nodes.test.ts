import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceBackend, BackendSnapshotResult } from '@agent-device/contracts/backend';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';
import { createAgentDevice } from '../../../runtime.ts';
import { selector } from './selector-read-utils.ts';
import { NEVER_SETTLED_HINT } from './settle.ts';
import {
  buttonSnapshot,
  createFakeClock,
  createSettleDevice,
  welcomeSnapshot,
} from './__tests__/settle-device-fixtures.ts';

test('settled press --settle omits changingNodes', async () => {
  const before = buttonSnapshot();
  const after = welcomeSnapshot();
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: captures === 1 ? before : after };
    },
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    settle: {},
  });

  assert.equal(result.settle?.settled, true);
  assert.equal(result.settle?.changingNodes, undefined);
});

test('never-settling press --settle names the changing node without issuing diff refs', async () => {
  const before = buttonSnapshot();
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      if (captures === 1) return { snapshot: before };
      return {
        snapshot: makeSnapshotState([
          {
            index: 0,
            depth: 0,
            type: 'Button',
            label: 'Pause',
            rect: { x: 10, y: 80, width: 100, height: 40 },
            hittable: true,
          },
          {
            index: 1,
            depth: 0,
            type: 'StaticText',
            label: `Tick ${captures}`,
            rect: { x: 10, y: 20, width: 100, height: 40 },
            hittable: true,
          },
        ]),
      };
    },
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    settle: { quietMs: 500, timeoutMs: 2_000 },
  });

  const settle = result.settle;
  assert.ok(settle);
  assert.equal(settle.settled, false);
  assert.equal(settle.hint, NEVER_SETTLED_HINT);
  assert.equal(settle.diff, undefined);
  assert.deepEqual(settle.changingNodes, [{ ref: 'e2', label: `Tick ${captures}` }]);
});

test('never-settling press --settle caps changingNodes to the first five nodes', async () => {
  const before = buttonSnapshot();
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      if (captures === 1) return { snapshot: before };
      return {
        snapshot: makeSnapshotState(
          Array.from({ length: 7 }, (_, index) => ({
            index,
            depth: 0,
            type: 'StaticText',
            label: `Clock ${index + 1}: ${captures}`,
            rect: { x: 10, y: index * 30, width: 120, height: 24 },
            hittable: true,
          })),
        ),
      };
    },
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    settle: { quietMs: 500, timeoutMs: 2_000 },
  });

  assert.equal(result.settle?.settled, false);
  assert.deepEqual(result.settle?.changingNodes, [
    { ref: 'e1', label: `Clock 1: ${captures}` },
    { ref: 'e2', label: `Clock 2: ${captures}` },
    { ref: 'e3', label: `Clock 3: ${captures}` },
    { ref: 'e4', label: `Clock 4: ${captures}` },
    { ref: 'e5', label: `Clock 5: ${captures}` },
  ]);
});

test('never-settling press --settle preserves changingNodes when the final capture hits the deadline', async () => {
  const before = buttonSnapshot();
  let captures = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: (context) => {
        captures += 1;
        if (captures === 1) return Promise.resolve({ snapshot: before });
        if (captures <= 3) {
          return Promise.resolve({
            snapshot: makeSnapshotState([
              {
                index: 0,
                depth: 0,
                type: 'Button',
                label: 'Pause',
                rect: { x: 10, y: 80, width: 100, height: 40 },
                hittable: true,
              },
              {
                index: 1,
                depth: 0,
                type: 'StaticText',
                label: `00:0${captures}`,
                rect: { x: 10, y: 20, width: 100, height: 40 },
                hittable: true,
              },
            ]),
          });
        }
        return new Promise<BackendSnapshotResult>((_resolve, reject) => {
          context.signal?.addEventListener('abort', () => reject(context.signal?.reason), {
            once: true,
          });
        });
      },
      tap: async () => ({ ok: true }),
      fill: async () => ({ ok: true }),
      longPress: async () => ({ ok: true }),
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot: before }]),
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    settle: { quietMs: 500, timeoutMs: 1_000 },
  });

  assert.equal(result.settle?.settled, false);
  assert.deepEqual(result.settle?.changingNodes, [{ ref: 'e2', label: '00:03' }]);
});
