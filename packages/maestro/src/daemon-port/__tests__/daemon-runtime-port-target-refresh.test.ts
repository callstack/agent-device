import { expect, test } from 'vitest';
import type { MaestroDaemonOperationInvoke } from '../daemon-runtime-port-support.ts';
import type { MaestroDaemonOperationRequest } from '../daemon-runtime-public-operation.ts';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import { makeRuntimeEnvelope, makeDependencies } from './daemon-runtime-port-fixtures.ts';

test('falls back to fresh Maestro geometry when atomic iOS dispatch resolves off-screen', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  let clicks = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'click') {
        clicks += 1;
        return clicks === 1
          ? {
              ok: false,
              error: {
                code: 'ELEMENT_OFFSCREEN',
                message: 'element resolved off-screen during dispatch',
              },
            }
          : { ok: true, data: {} };
      }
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
              identifier: 'ready',
              rect: { x: 20, y: 40, width: 120, height: 44 },
            },
            {
              index: 2,
              parentIndex: 0,
              type: 'Button',
              identifier: 'continue',
              rect: { x: snapshots === 1 ? 20 : 160, y: 100, width: 120, height: 44 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  const observation = await port.observe({
    condition: { kind: 'visible', selector: { id: 'ready' } },
    timeoutMs: 0,
    generation: 0,
    env: {},
  });
  await port.execute({
    command: {
      kind: 'tapOn',
      source: { line: 2 },
      target: { space: 'target', selector: { id: 'continue' } },
    },
    generation: 0,
    cachedObservation: observation,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  expect(requests.map((request) => request.command)).toEqual([
    'snapshot',
    'click',
    'snapshot',
    'click',
  ]);
  expect(requests.filter(({ command }) => command === 'click').at(-1)?.flags?.maestro).toEqual({
    projectedTapPoint: true,
  });
  expect(requests.filter(({ command }) => command === 'click').at(-1)?.positionals).toEqual([
    '220',
    '122',
  ]);
});

test.each(['ios', 'android'] as const)(
  'refreshes filtered %s target geometry instead of reusing an observation rectangle',
  async (platform) => {
    const requests: MaestroDaemonOperationRequest[] = [];
    let snapshots = 0;
    const port = createDaemonMaestroRuntimePort({
      ...makeRuntimeEnvelope({ flags: { platform, replayBackend: 'maestro' } }),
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
                identifier: 'ready',
                rect: { x: 20, y: 40, width: 120, height: 44 },
              },
              {
                index: 2,
                parentIndex: 0,
                type: 'Button',
                identifier: 'continue',
                enabled: true,
                rect: { x: snapshots === 1 ? 20 : 160, y: 100, width: 120, height: 44 },
              },
              ...(snapshots === 1
                ? []
                : [
                    {
                      index: 3,
                      parentIndex: 0,
                      type: 'Other',
                      rect: { x: 0, y: 0, width: 402, height: 874 },
                    },
                  ]),
            ],
          },
        };
      },
      dependencies: makeDependencies(),
      platform,
    });

    const observation = await port.observe({
      condition: { kind: 'visible', selector: { id: 'ready' } },
      timeoutMs: 0,
      generation: 0,
      env: {},
    });
    await port.execute({
      command: {
        kind: 'tapOn',
        source: { line: 2 },
        target: { space: 'target', selector: { id: 'continue', enabled: true } },
      },
      generation: 0,
      cachedObservation: observation,
      env: {},
      targetTimeoutMs: 17_000,
      invalidateObservation() {},
    });

    expect(requests.map((request) => request.command)).toEqual(['snapshot', 'snapshot', 'click']);
    expect(
      requests.filter(({ command }) => command === 'click').map(({ positionals }) => positionals),
    ).toEqual([['220', '122']]);
    expect(requests.find(({ command }) => command === 'click')?.flags?.maestro).toEqual({
      projectedTapPoint: true,
    });
  },
);

test('captures fresh target state immediately after a same-generation observation', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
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
            identifier: 'ready',
            rect: { x: 20, y: 40, width: 120, height: 44 },
          },
          ...(snapshots === 1
            ? []
            : [
                {
                  index: 2,
                  parentIndex: 0,
                  type: 'Button',
                  identifier: 'continue',
                  rect: { x: 20, y: 100, width: 120, height: 44 },
                },
              ]),
        ],
      },
    };
  };
  const now = { value: 0 };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(now),
    platform: 'ios',
  });

  const observation = await port.observe({
    condition: { kind: 'visible', selector: { id: 'ready' } },
    timeoutMs: 0,
    generation: 0,
    env: {},
  });
  await port.execute({
    command: {
      kind: 'tapOn',
      source: { line: 2 },
      target: { space: 'target', selector: { id: 'continue' } },
    },
    generation: 0,
    cachedObservation: observation,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  expect(requests.map((request) => request.command)).toEqual(['snapshot', 'snapshot', 'click']);
  expect(now.value).toBe(0);
});
