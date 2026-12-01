import { expect, test } from 'vitest';
import type { MaestroDaemonOperationInvoke } from '../daemon-runtime-port-support.ts';
import type { MaestroDaemonOperationRequest } from '../daemon-runtime-public-operation.ts';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import { makeRuntimeEnvelope, makeDependencies } from './daemon-runtime-port-fixtures.ts';

test('fails scrollUntilVisible when the target stays absent', async () => {
  const clock = { value: 0 };
  const requests: MaestroDaemonOperationRequest[] = [];
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
    requests.push(request);
    if (request.command === 'scroll') {
      clock.value += Number(request.input?.durationMs ?? 0);
      return { ok: true, data: {} };
    }
    return request.command === 'snapshot'
      ? {
          ok: true,
          data: {
            createdAt: 0,
            nodes: [
              {
                index: 0,
                type: 'Application',
                rect: { x: 0, y: 0, width: 402, height: 874 },
              },
            ],
          },
        }
      : { ok: true, data: {} };
  };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(clock),
    platform: 'ios',
  });

  await expect(
    port.execute({
      command: {
        kind: 'scrollUntilVisible',
        source: { line: 2 },
        element: { text: 'Discover' },
        direction: 'up',
        timeout: 500,
      },
      generation: 0,
      env: {},
      invalidateObservation() {},
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Maestro scrollUntilVisible target did not become visible.',
  });
  expect(requests.filter(({ command }) => command === 'scroll')).toHaveLength(1);
  expect(requests.filter(({ command }) => command === 'snapshot')).toHaveLength(3);
});

test('scrolls until the target is fully visible in the screen viewport', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      return {
        ok: true,
        data: {
          createdAt: snapshots,
          nodes: [
            {
              index: 0,
              type: 'Application',
              rect: { x: 0, y: 0, width: 402, height: 874 },
            },
            {
              index: 1,
              parentIndex: 0,
              type: 'Text',
              label: 'Discover',
              rect:
                snapshots === 1
                  ? { x: 20, y: 850, width: 120, height: 48 }
                  : { x: 20, y: 700, width: 120, height: 48 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  const result = await port.execute({
    command: {
      kind: 'scrollUntilVisible',
      source: { line: 2 },
      element: { text: 'Discover' },
      direction: 'up',
      timeout: 2_000,
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.filter(({ command }) => command === 'scroll')).toHaveLength(1);
  expect(requests.filter(({ command }) => command === 'snapshot')).toHaveLength(3);
  expect(result.observation).toMatchObject({ generation: 1, matched: true });
  expect(result.observation?.identity).toMatch(/^maestro-observation-/);
});

test.each([
  { name: 'absent target', undecidable: false, findsTarget: true },
  { name: 'undecidable target', undecidable: true, findsTarget: true },
  { name: 'undecidable target through the deadline', undecidable: true, findsTarget: false },
])(
  'swipes inside the visible vertical container with an $name',
  async ({ undecidable, findsTarget }) => {
    const requests: MaestroDaemonOperationRequest[] = [];
    let scrolled = false;
    const port = createDaemonMaestroRuntimePort({
      ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
      invoke: async (request) => {
        requests.push(request);
        if (request.command === 'gesture') scrolled = true;
        if (request.command !== 'snapshot') return { ok: true, data: {} };
        return {
          ok: true,
          data: {
            createdAt: 0,
            nodes: [
              { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
              {
                index: 1,
                parentIndex: 0,
                type: 'ScrollView',
                rect: { x: 0, y: 100, width: 402, height: 650 },
              },
              ...(scrolled && findsTarget
                ? [
                    {
                      index: 2,
                      parentIndex: 1,
                      type: 'Button',
                      label: 'Open form',
                      rect: { x: 20, y: 600, width: 180, height: 44 },
                    },
                  ]
                : undecidable
                  ? [
                      {
                        index: 2,
                        parentIndex: 1,
                        type: 'Text',
                        label: 'Terms and conditions\n'.repeat(800),
                      },
                    ]
                  : []),
            ],
          },
        };
      },
      dependencies: makeDependencies(),
      platform: 'ios',
    });

    const result = port.execute({
      command: {
        kind: 'scrollUntilVisible',
        source: { line: 2 },
        element: { text: '.*Open form' },
        direction: 'down',
        timeout: 2_000,
      },
      generation: 0,
      env: {},
      invalidateObservation() {},
    });

    if (findsTarget) {
      await expect(result).resolves.toMatchObject({ observation: { matched: true } });
    } else {
      await expect(result).rejects.toMatchObject({
        details: { reason: 'maestro_selector_regex_indeterminate' },
      });
    }

    const gesture = requests.find(({ command }) => command === 'gesture');
    expect(gesture).toMatchObject({
      input: {
        kind: 'pan',
        origin: { x: 201, y: 425 },
        delta: { x: 0, y: -260 },
        durationMs: 601,
      },
      dispatch: { gestureViewport: { x: 0, y: 100, width: 402, height: 650 } },
    });
    expect(requests.some(({ command }) => command === 'scroll')).toBe(false);
  },
);

test('ignores a larger scroll container that does not intersect the application viewport', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      return {
        ok: true,
        data: {
          createdAt: snapshots,
          nodes: [
            { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
            {
              index: 1,
              parentIndex: 0,
              type: 'ScrollView',
              rect: { x: 0, y: 1_000, width: 402, height: 1_400 },
            },
            {
              index: 2,
              parentIndex: 0,
              type: 'ScrollView',
              rect: { x: 0, y: 100, width: 402, height: 650 },
            },
            ...(snapshots < 3
              ? []
              : [
                  {
                    index: 3,
                    parentIndex: 2,
                    type: 'Button',
                    identifier: 'home-open-form',
                    rect: { x: 20, y: 600, width: 180, height: 44 },
                  },
                ]),
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.execute({
    command: {
      kind: 'scrollUntilVisible',
      source: { line: 2 },
      element: { id: 'home-open-form' },
      direction: 'down',
      timeout: 2_000,
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.find(({ command }) => command === 'gesture')).toMatchObject({
    input: { origin: { x: 201, y: 425 }, delta: { x: 0, y: -260 } },
    dispatch: { gestureViewport: { x: 0, y: 100, width: 402, height: 650 } },
  });
});

test("prefers the target's visible nested scroll container over its visible ancestor", async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      return {
        ok: true,
        data: {
          createdAt: snapshots,
          nodes: [
            { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
            {
              index: 1,
              parentIndex: 0,
              type: 'ScrollView',
              rect: { x: 0, y: 100, width: 402, height: 650 },
            },
            {
              index: 2,
              parentIndex: 1,
              type: 'ScrollView',
              rect: { x: 40, y: 200, width: 322, height: 450 },
            },
            {
              index: 3,
              parentIndex: 2,
              type: 'Button',
              identifier: 'nested-target',
              rect:
                snapshots < 3
                  ? { x: 60, y: 900, width: 180, height: 44 }
                  : { x: 60, y: 500, width: 180, height: 44 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.execute({
    command: {
      kind: 'scrollUntilVisible',
      source: { line: 2 },
      element: { id: 'nested-target' },
      direction: 'down',
      timeout: 2_000,
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.find(({ command }) => command === 'gesture')).toMatchObject({
    input: { origin: { x: 201, y: 425 }, delta: { x: 0, y: -180 } },
    dispatch: { gestureViewport: { x: 40, y: 200, width: 322, height: 450 } },
  });
});

test('does not treat a target larger than the viewport as fully visible', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      return {
        ok: true,
        data: {
          createdAt: snapshots,
          nodes: [
            { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
            {
              index: 1,
              parentIndex: 0,
              type: 'Text',
              label: 'Discover',
              rect:
                snapshots <= 4
                  ? { x: 0, y: 0, width: 402, height: 1_200 }
                  : { x: 20, y: 700, width: 120, height: 48 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.execute({
    command: {
      kind: 'scrollUntilVisible',
      source: { line: 2 },
      element: { text: 'Discover' },
      direction: 'up',
      timeout: 2_000,
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.filter(({ command }) => command === 'scroll')).toHaveLength(2);
});
