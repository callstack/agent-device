import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  executeMaestroFlow,
  inspectMaestroFlow,
  type MaestroSelector,
} from '@agent-device/maestro';
import type { MaestroDaemonOperationInvoke } from '../daemon-runtime-port-support.ts';
import type { MaestroDaemonOperationRequest } from '../daemon-runtime-public-operation.ts';
import { PNG } from '@agent-device/capture-kit/png';
import {
  emitDiagnostic,
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import { MAESTRO_OBSERVATION_POLL_MS } from '../daemon-runtime-port-observation.ts';
import {
  makeRuntimeEnvelope,
  makeDependencies,
  makeSnapshot,
  noMaestroIncludeSources,
} from './daemon-runtime-port-fixtures.ts';
import { mkdtempForTestSync } from '../../tmp-dir.fixtures.ts';
import { formatRole, type Point, type Rect } from '@agent-device/kernel/snapshot';

test('registers Maestro inputText as sensitive before nested platform work', async () => {
  const root = mkdtempForTestSync('agent-device-maestro-input-diagnostics-');
  const logPath = path.join(root, 'request.ndjson');
  const text = 'opaque-maestro-input';
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      if (request.command === 'type') {
        emitDiagnostic({
          phase: 'platform_echo',
          data: { message: `Backend echoed ${request.positionals?.[0]}` },
        });
      }
      return request.command === 'snapshot'
        ? { ok: true, data: { nodes: [], createdAt: 0 } }
        : { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await withDiagnosticsScope({ command: 'replay', logPath }, async () => {
    await port.execute({
      command: { kind: 'inputText', source: { line: 2 }, text },
      generation: 0,
      env: {},
      invalidateObservation() {},
    });
    flushDiagnosticsToSessionFile({ force: true });
  });

  const diagnostics = fs.readFileSync(logPath, 'utf8');
  expect(diagnostics).not.toContain(text);
  expect(diagnostics).toContain('Backend echoed [REDACTED]');
});

test('iOS map-form launch arguments pass non-boolean keys with a leading dash, like Maestro', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.execute({
    command: {
      kind: 'launchApp',
      source: { line: 2 },
      appId: 'com.example.app',
      launchArguments: { kind: 'map', values: { seed: 7, '-mode': 'demo', verbose: true } },
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests[0]).toEqual(
    expect.objectContaining({
      command: 'open',
      flags: expect.objectContaining({
        launchArgs: ['-seed', '7', '-mode', 'demo', 'verbose', 'true'],
      }),
    }),
  );
});

test('delegates lifecycle and coordinate gestures through public daemon commands', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
    requests.push(request);
    return request.command === 'snapshot'
      ? {
          ok: true,
          data: {
            nodes: [
              {
                index: 0,
                type: 'Application',
                kind: formatRole('Application'),
                rect: { x: 0, y: 0, width: 393, height: 852 },
              },
            ],
          },
        }
      : { ok: true, data: {} };
  };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await port.execute({
    command: {
      kind: 'launchApp',
      source: { line: 2 },
      appId: 'com.example.app',
      clearState: true,
      launchArguments: { kind: 'map', values: { seed: 7, '-mode': 'demo', verbose: true } },
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });
  await port.execute({
    command: {
      kind: 'swipe',
      source: { line: 3 },
      gesture: {
        kind: 'coordinates',
        start: { space: 'absolute', x: 360, y: 400 },
        end: { space: 'absolute', x: 40, y: 400 },
        duration: 240,
      },
    },
    generation: 1,
    env: {},
    invalidateObservation() {},
  });

  expect(requests).toEqual([
    expect.objectContaining({
      command: 'open',
      positionals: ['com.example.app'],
      flags: expect.objectContaining({
        clearAppState: true,
        launchArgs: ['seed', '7', '-mode', 'demo', 'verbose', 'true'],
      }),
    }),
    expect.objectContaining({ command: 'snapshot' }),
    expect.objectContaining({ command: 'snapshot' }),
    expect.objectContaining({
      command: 'gesture',
      positionals: [],
      input: {
        kind: 'pan',
        origin: { x: 360, y: 400 },
        delta: { x: -320, y: 0 },
        durationMs: 240,
      },
    }),
  ]);
});

test('projects standalone clearState to settings without opening the app', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
    requests.push(request);
    return { ok: true, data: {} };
  };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await port.execute({
    command: { kind: 'clearState', source: { line: 2 }, appId: 'com.example.app' },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });
  await port.execute({
    command: { kind: 'clearState', source: { line: 3 } },
    generation: 1,
    env: {},
    appId: 'com.example.session',
    invalidateObservation() {},
  });

  expect(requests).toEqual([
    expect.objectContaining({
      command: 'settings',
      positionals: ['clear-app-state', 'com.example.app'],
    }),
    expect.objectContaining({
      command: 'settings',
      positionals: ['clear-app-state', 'com.example.session'],
    }),
  ]);
});

test('projects standalone killApp to an app-only close carrying the kill mode', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
    requests.push(request);
    return { ok: true, data: {} };
  };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await port.execute({
    command: { kind: 'killApp', source: { line: 2 }, appId: 'com.example.app' },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });
  await port.execute({
    command: { kind: 'killApp', source: { line: 3 } },
    generation: 1,
    env: {},
    appId: 'com.example.session',
    invalidateObservation() {},
  });

  expect(requests).toEqual([
    expect.objectContaining({
      command: 'close',
      positionals: ['com.example.app'],
      dispatch: { closeAppOnly: true, killApp: true },
    }),
    expect.objectContaining({
      command: 'close',
      positionals: ['com.example.session'],
      dispatch: { closeAppOnly: true, killApp: true },
    }),
  ]);
});

test('uses the direct viewport without snapshot and pairs it with the nested gesture request', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const viewport = { x: 10, y: 20, width: 400, height: 800 };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'snapshot') throw new Error('gesture viewport must not snapshot');
      if (request.command === 'runtime') return { ok: true, data: { viewport } };
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await port.execute({
    command: {
      kind: 'swipe',
      source: { line: 3 },
      gesture: {
        kind: 'coordinates',
        start: { space: 'percent', x: 90, y: 50 },
        end: { space: 'percent', x: 10, y: 50 },
        duration: 300,
      },
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.at(-1)).toMatchObject({
    command: 'gesture',
    input: {
      kind: 'pan',
      origin: { x: 370, y: 420 },
      delta: { x: -320, y: 0 },
      durationMs: 300,
    },
    dispatch: {
      gestureExecutionProfile: 'endpoint-hold',
      gestureViewport: viewport,
    },
  });
  expect(requests.map(({ command }) => command)).toEqual(['runtime', 'gesture']);
});

test('uses an observation as the baseline for a later mutation barrier', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const clock = { value: 0 };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      return {
        ok: true,
        data: {
          nodes: [
            {
              index: 0,
              identifier: 'pageNumber2',
              rect: { x: 20, y: 100, width: 120, height: 44 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(clock),
    platform: 'ios',
  });

  await port.execute({
    command: {
      kind: 'swipe',
      source: { line: 2 },
      gesture: {
        kind: 'coordinates',
        start: { space: 'absolute', x: 360, y: 400 },
        end: { space: 'absolute', x: 40, y: 400 },
        duration: 100,
      },
    },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });
  const observation = await port.observe({
    condition: { kind: 'visible', selector: { id: 'pageNumber2' } },
    timeoutMs: 500,
    generation: 1,
    env: {},
  });
  await port.execute({
    command: {
      kind: 'swipe',
      source: { line: 3 },
      gesture: {
        kind: 'coordinates',
        start: { space: 'absolute', x: 360, y: 400 },
        end: { space: 'absolute', x: 40, y: 400 },
        duration: 100,
      },
    },
    generation: 1,
    env: {},
    invalidateObservation() {},
  });

  expect(observation).toMatchObject({ matched: true });
  expect(requests.map(({ command }) => command)).toEqual([
    'gesture',
    'snapshot',
    'snapshot',
    'gesture',
  ]);
  expect(port.readMetrics?.()).toEqual({
    hierarchyCaptures: 2,
    screenshotCaptures: 0,
    tapRetries: 0,
    settleLatches: 1,
    settleTimeouts: 0,
  });
  expect(clock.value).toBe(MAESTRO_OBSERVATION_POLL_MS);
});

test('settles a gesture before dispatching another gesture', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const clock = { value: 0 };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      return request.command === 'snapshot'
        ? {
            ok: true,
            data: {
              nodes: [
                {
                  index: 0,
                  identifier: 'pageNumber1',
                  rect: { x: 20, y: 100, width: 120, height: 44 },
                },
              ],
            },
          }
        : { ok: true, data: {} };
    },
    dependencies: makeDependencies(clock),
    platform: 'android',
  });
  const swipe = (generation: number) =>
    port.execute({
      command: {
        kind: 'swipe',
        source: { line: generation + 2 },
        gesture: {
          kind: 'coordinates',
          start: { space: 'absolute', x: 360, y: 400 },
          end: { space: 'absolute', x: 40, y: 400 },
          duration: 100,
        },
      },
      generation,
      env: {},
      invalidateObservation() {},
    });

  await swipe(0);
  await swipe(1);

  expect(requests.map(({ command }) => command)).toEqual([
    'gesture',
    'snapshot',
    'snapshot',
    'gesture',
  ]);
  expect(clock.value).toBe(MAESTRO_OBSERVATION_POLL_MS);
});

test('carries the runtime envelope flags into every projected operation', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({
      flags: {
        platform: 'android',
        target: 'mobile',
        noRecord: true,
      },
    }),
    invoke: async (request) => {
      requests.push(request);
      return request.command === 'snapshot'
        ? {
            ok: true,
            data: {
              nodes: [
                {
                  index: 0,
                  type: 'Application',
                  kind: formatRole('Application'),
                  rect: { x: 0, y: 0, width: 393, height: 852 },
                },
              ],
            },
          }
        : { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await port.execute({
    command: { kind: 'launchApp', source: { line: 2 }, appId: 'com.example.app' },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });
  await port.execute({
    command: { kind: 'back', source: { line: 3 } },
    generation: 1,
    env: {},
    invalidateObservation() {},
  });

  expect(requests).toHaveLength(4);
  expect(requests[0]).toMatchObject({
    flags: {
      platform: 'android',
      target: 'mobile',
      noRecord: true,
      relaunch: true,
    },
  });
  for (const request of requests.slice(1)) {
    expect(request).toMatchObject({
      flags: {
        platform: 'android',
        target: 'mobile',
        noRecord: true,
      },
    });
  }
});

test('preserves native Enter dispatch failures', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      return request.command === 'keyboard'
        ? {
            ok: false,
            error: { code: 'UNSUPPORTED_OPERATION', message: 'Key dispatch is unsupported.' },
          }
        : { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await expect(
    port.execute({
      command: { kind: 'pressKey', source: { line: 2 }, key: 'enter' },
      generation: 0,
      env: {},
      invalidateObservation() {},
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });

  expect(requests.map(({ command }) => command)).toEqual(['keyboard']);
});

test('does not repeat Enter after an ambiguous keyboard failure', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      return {
        ok: false,
        error: { code: 'COMMAND_FAILED', message: 'Keyboard dispatch timed out.' },
      };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  await expect(
    port.execute({
      command: { kind: 'pressKey', source: { line: 2 }, key: 'enter' },
      generation: 0,
      env: {},
      invalidateObservation() {},
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(requests.map(({ command }) => command)).toEqual(['keyboard']);
});

test('keeps absent negative observations, script output, and artifacts typed', async () => {
  const root = mkdtempForTestSync('agent-device-maestro-daemon-port-');
  const sourcePath = path.join(root, 'flow.yaml');
  fs.writeFileSync(sourcePath, '---\n- runScript: setup.js\n');
  fs.writeFileSync(path.join(root, 'setup.js'), 'output.token = PREFIX + "-ready";\n');
  const invoke: MaestroDaemonOperationInvoke = async (request) => {
    if (request.command === 'snapshot') {
      return {
        ok: true,
        data: {
          createdAt: 0,
          nodes: [
            {
              index: 0,
              type: 'Application',
              kind: formatRole('Application'),
              rect: { x: 0, y: 0, width: 402, height: 874 },
            },
          ],
        },
      };
    }
    if (request.command === 'screenshot') {
      return { ok: true, data: { path: path.join(root, 'shot.png') } };
    }
    return { ok: true, data: {} };
  };
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke,
    dependencies: makeDependencies(),
    platform: 'ios',
    sourcePath,
  });

  await expect(
    port.observe({
      condition: { kind: 'notVisible', selector: { id: 'loading' } },
      timeoutMs: 0,
      generation: 0,
      env: { PREFIX: 'typed' },
    }),
  ).resolves.toMatchObject({ matched: true, candidateCount: 0 });
  await expect(
    port.execute({
      command: { kind: 'runScript', source: { path: sourcePath, line: 2 }, file: 'setup.js' },
      generation: 0,
      env: { PREFIX: 'typed' },
      invalidateObservation() {},
    }),
  ).resolves.toMatchObject({ outputEnv: { 'output.token': 'typed-ready' } });
  await expect(
    port.execute({
      command: { kind: 'takeScreenshot', source: { line: 3 }, path: 'shot.png' },
      generation: 0,
      env: { PREFIX: 'typed' },
      invalidateObservation() {},
    }),
  ).resolves.toMatchObject({ artifactPaths: [path.join(root, 'shot.png')] });
});

test('takes one final observation when polling wakes after the deadline', async () => {
  const now = { value: 0 };
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      return {
        ok: true,
        data: {
          createdAt: now.value,
          nodes: [
            {
              index: 0,
              type: 'Application',
              kind: formatRole('Application'),
              rect: { x: 0, y: 0, width: 402, height: 874 },
            },
            ...(now.value < 500
              ? []
              : [
                  {
                    index: 1,
                    parentIndex: 0,
                    type: 'Text',
                    kind: formatRole('Text'),
                    identifier: 'ready',
                    rect: { x: 20, y: 40, width: 120, height: 44 },
                  },
                ]),
          ],
        },
      };
    },
    dependencies: {
      now: () => now.value,
      sleep: async (milliseconds) => {
        now.value += milliseconds + 1;
      },
    },
    platform: 'android',
  });

  await expect(
    port.observe({
      condition: { kind: 'visible', selector: { id: 'ready' } },
      timeoutMs: 500,
      generation: 0,
      env: {},
    }),
  ).resolves.toMatchObject({ matched: true });
  expect(snapshots).toBe(Math.ceil(500 / MAESTRO_OBSERVATION_POLL_MS) + 1);
});

test('waitForAnimationToEnd uses two unstabilized screenshot captures', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const screenshot = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'android', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'screenshot') {
        await fs.promises.writeFile(request.positionals[0]!, screenshot);
      }
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'android',
  });

  const result = await port.execute({
    command: { kind: 'waitForAnimationToEnd', source: { line: 2 }, timeout: 0 },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests.map(({ command }) => command)).toEqual(['screenshot', 'screenshot']);
  expect(requests.every(({ flags }) => flags?.screenshotNoStabilize === true)).toBe(true);
  expect(
    requests.every(({ flags }) => flags?.maestro?.screenshotCaptureBackend === undefined),
  ).toBe(true);
  expect(result).not.toHaveProperty('visualStabilityReached');
});

test('waitForAnimationToEnd uses the persistent runner capture backend on iOS', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const screenshot = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'screenshot') {
        await fs.promises.writeFile(request.positionals[0]!, screenshot);
      }
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.execute({
    command: { kind: 'waitForAnimationToEnd', source: { line: 2 }, timeout: 0 },
    generation: 0,
    env: {},
    invalidateObservation() {},
  });

  expect(requests).toHaveLength(2);
  expect(requests.every(({ flags }) => flags?.screenshotNoStabilize === true)).toBe(true);
  expect(requests.every(({ flags }) => flags?.maestro?.screenshotCaptureBackend === 'runner')).toBe(
    true,
  );
});

test('waitForAnimationToEnd between two taps does not throw a stability-generation mismatch', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const screenshot = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      kind: formatRole('Button'),
      identifier: 'settings',
      label: 'Settings',
      rect: { x: 20, y: 40, width: 120, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      kind: formatRole('Button'),
      identifier: 'catalog',
      label: 'Catalog',
      rect: { x: 20, y: 100, width: 120, height: 44 },
    },
  ]);

  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'snapshot') return { ok: true, data: snapshot };
      if (request.command === 'screenshot') {
        await fs.promises.writeFile(request.positionals[0]!, screenshot);
      }
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  const flow = inspectMaestroFlow(
    [
      'appId: com.callstack.agentdevicelab',
      '---',
      '- tapOn:',
      '    text: Settings',
      '- waitForAnimationToEnd: 0',
      '- tapOn:',
      '    text: Catalog',
    ].join('\n'),
    '/flows/settled.yaml',
  );

  const result = await executeMaestroFlow(flow, port, { readSource: noMaestroIncludeSources });

  expect(result).toMatchObject({ ok: true, replayed: 3 });
  expect(requests.map(({ command }) => command)).toEqual([
    'snapshot',
    'click',
    'screenshot',
    'screenshot',
    'snapshot',
    'click',
  ]);
});

test('timed-out waitForAnimationToEnd retains the pending hierarchy settle', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const clock = { value: 0 };
  const firstScreenshot = new PNG({ width: 1, height: 1 });
  firstScreenshot.data[3] = 255;
  const secondScreenshot = new PNG({ width: 1, height: 1 });
  secondScreenshot.data[0] = 255;
  secondScreenshot.data[3] = 255;
  const screenshots = [PNG.sync.write(firstScreenshot), PNG.sync.write(secondScreenshot)];
  let screenshotIndex = 0;
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      kind: formatRole('Button'),
      identifier: 'settings',
      label: 'Settings',
      rect: { x: 20, y: 40, width: 120, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      kind: formatRole('Button'),
      identifier: 'catalog',
      label: 'Catalog',
      rect: { x: 20, y: 100, width: 120, height: 44 },
    },
  ]);

  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'snapshot') return { ok: true, data: snapshot };
      if (request.command === 'screenshot') {
        await fs.promises.writeFile(
          request.positionals[0]!,
          screenshots[screenshotIndex++ % screenshots.length]!,
        );
      }
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(clock),
    platform: 'ios',
  });

  const flow = inspectMaestroFlow(
    [
      'appId: com.callstack.agentdevicelab',
      '---',
      '- tapOn:',
      '    text: Settings',
      '- waitForAnimationToEnd: 0',
      '- tapOn:',
      '    text: Catalog',
    ].join('\n'),
    '/flows/timed-out.yaml',
  );

  const result = await executeMaestroFlow(flow, port, { readSource: noMaestroIncludeSources });

  expect(result).toMatchObject({ ok: true, replayed: 3 });
  expect(clock.value).toBe(MAESTRO_OBSERVATION_POLL_MS);
  expect(requests.map(({ command }) => command)).toEqual([
    'snapshot',
    'click',
    'screenshot',
    'screenshot',
    'snapshot',
    'click',
  ]);
});

type UpstreamParentTapVector = {
  id: string;
  selector: MaestroSelector;
  nodes: Array<{
    key: string;
    parentKey?: string;
    identifier: string;
    clickable?: boolean;
    rect: Rect | null;
  }>;
  tapPoint?: Point;
};

test.each(['atomic-selector', 'coordinate'] as const)(
  'Maestro %s tap preserves pinned upstream parent center over an interactive child',
  async (dispatch) => {
    const fixture = JSON.parse(
      fs.readFileSync(
        new URL(
          '../../../../../scripts/maestro-conformance/fixtures/layer2-semantics.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { treeVectors: UpstreamParentTapVector[] };
    const vector = fixture.treeVectors.find(
      ({ id }) => id === 'tap-parent-center-over-interactive-child',
    );
    expect(vector?.tapPoint).toBeDefined();
    if (!vector?.tapPoint) throw new Error('Missing generated Maestro parent tap vector');
    const indexByKey = new Map(vector.nodes.map((node, index) => [node.key, index]));
    const snapshot = makeSnapshot(
      vector.nodes.map((node, index) => ({
        index,
        parentIndex: node.parentKey === undefined ? undefined : indexByKey.get(node.parentKey),
        identifier: node.identifier,
        type: node.clickable ? 'Button' : 'Other',
        rect: node.rect ?? undefined,
        hittable: true,
      })),
    );
    const requests: MaestroDaemonOperationRequest[] = [];
    const port = createDaemonMaestroRuntimePort({
      ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
      invoke: async (request) => {
        requests.push(request);
        return { ok: true, data: request.command === 'snapshot' ? snapshot : {} };
      },
      dependencies: makeDependencies(),
      platform: 'ios',
    });

    await port.execute({
      command: {
        kind: 'tapOn',
        source: { line: 2 },
        target: {
          space: 'target',
          selector: { ...vector.selector, ...(dispatch === 'coordinate' ? { index: 0 } : {}) },
        },
      },
      generation: 0,
      env: {},
      invalidateObservation() {},
    });

    expect(requests.map(({ command }) => command)).toEqual(['snapshot', 'click']);
    const click = requests[1];
    if (dispatch === 'atomic-selector') {
      expect(click?.positionals).toEqual(['id="card"']);
      expect(click?.flags?.maestro).toMatchObject({
        allowNonHittableCoordinateFallback: true,
        expectedTapPoint: vector.tapPoint,
      });
    } else {
      expect(click?.positionals).toEqual([String(vector.tapPoint.x), String(vector.tapPoint.y)]);
    }
  },
);

test.each([false, true])(
  'a flow screenshot step asks the daemon for the capture the network surface allows: publicNetworkOnly=%s',
  async (publicNetworkOnly) => {
    const root = mkdtempForTestSync('agent-device-maestro-remote-screenshot-');
    const requests: MaestroDaemonOperationRequest[] = [];
    const port = createDaemonMaestroRuntimePort({
      ...makeRuntimeEnvelope({
        flags: { platform: 'android', replayBackend: 'maestro' },
        publicNetworkOnly,
      }),
      invoke: async (request) => {
        requests.push(request);
        return { ok: true, data: { path: path.join(root, 'minted-by-daemon.png') } };
      },
      dependencies: makeDependencies(),
      platform: 'android',
    });

    await expect(
      port.execute({
        command: { kind: 'takeScreenshot', source: { line: 2 }, path: 'flow-shot.png' },
        generation: 0,
        env: {},
        invalidateObservation() {},
      }),
    ).resolves.toMatchObject({ artifactPaths: [path.join(root, 'minted-by-daemon.png')] });

    const [dispatched] = requests;
    expect(dispatched?.command).toBe('screenshot');
    if (publicNetworkOnly) {
      // The flow script is untrusted on the public network surface, so it may not choose a
      // destination on the daemon host: the capture asks the daemon for its own file.
      expect(dispatched?.positionals).toEqual([]);
    } else {
      expect(dispatched?.positionals).toEqual(['flow-shot.png']);
    }
  },
);
