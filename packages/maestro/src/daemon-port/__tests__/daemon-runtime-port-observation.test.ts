import { expect, test } from 'vitest';
import { resolveSnapshotRole } from '@agent-device/kernel/snapshot';
import {
  executeMaestroFlow,
  inspectMaestroFlow,
  type MaestroObservation,
} from '@agent-device/maestro';
import type { MaestroDaemonOperationRequest } from '../daemon-runtime-public-operation.ts';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import {
  MAESTRO_OBSERVATION_POLL_MS,
  maestroSnapshotSignature,
  observeTypedMaestroCondition,
  resolveTypedMaestroTarget,
  waitForTypedSnapshotStability,
} from '../daemon-runtime-port-observation.ts';
import {
  makeRuntimeEnvelope,
  makeDependencies,
  makeSnapshot,
  noMaestroIncludeSources,
} from './daemon-runtime-port-fixtures.ts';

test('replaces pre-mutation evidence with the stable post-mutation snapshot', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  let snapshots = 0;
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command !== 'snapshot') return { ok: true, data: {} };
      snapshots += 1;
      const targetX = snapshots >= 2 ? 40 : 200;
      return {
        ok: true,
        data: {
          createdAt: snapshots,
          nodes: [
            {
              index: 0,
              type: 'Application',
              kind: resolveSnapshotRole({ type: 'Application' }),
              rect: { x: 0, y: 0, width: 402, height: 874 },
            },
            {
              index: 1,
              parentIndex: 0,
              type: 'Text',
              kind: resolveSnapshotRole({ type: 'Text' }),
              identifier: 'ready',
              rect: { x: 20, y: 40, width: 120, height: 44 },
            },
            {
              index: 2,
              parentIndex: 0,
              type: 'Button',
              kind: resolveSnapshotRole({ type: 'Button' }),
              identifier: 'continue',
              rect: { x: targetX, y: 100, width: 120, height: 44 },
            },
          ],
        },
      };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  await port.observe({
    condition: { kind: 'visible', selector: { id: 'ready' } },
    timeoutMs: 0,
    generation: 0,
    env: {},
  });
  await port.execute({
    command: { kind: 'inputText', source: { line: 2 }, text: 'hello' },
    generation: 0,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });
  await port.execute({
    command: {
      kind: 'tapOn',
      source: { line: 3 },
      target: { space: 'target', selector: { id: 'continue' } },
    },
    generation: 1,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  expect(requests.map((request) => request.command)).toEqual([
    'snapshot',
    'type',
    'snapshot',
    'snapshot',
    'click',
  ]);
  expect(requests.at(-1)?.positionals).toEqual(['id="continue"']);
  expect(requests.at(-1)?.flags?.maestro?.expectedTapPoint).toEqual({ x: 100, y: 122 });
});

test('computes expensive target evidence only for the command policies that consume it', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      identifier: 'continue',
      hittable: true,
      rect: { x: 20, y: 40, width: 120, height: 44 },
    },
  ]);
  const base = {
    context: { generation: 0, env: {} },
    snapshot,
    platform: 'ios' as const,
  };

  const ordinary = resolveTypedMaestroTarget({
    ...base,
    query: { selector: { id: 'continue' }, purpose: 'tap', timeoutMs: 0 },
  });
  const atomicRetry = resolveTypedMaestroTarget({
    ...base,
    query: {
      selector: { id: 'continue' },
      purpose: 'tap',
      timeoutMs: 0,
      allowAtomicSelectorDispatch: true,
      includeSurfaceSignature: true,
    },
  });
  const relational = resolveTypedMaestroTarget({
    ...base,
    query: {
      selector: { id: 'continue', index: 0 },
      purpose: 'tap',
      timeoutMs: 0,
      allowAtomicSelectorDispatch: true,
    },
  });

  expect(ordinary).not.toHaveProperty('surfaceSignature');
  expect(ordinary).not.toHaveProperty('dispatchSelector');
  expect(atomicRetry.surfaceSignature).toMatch(/^[a-f0-9]{64}$/);
  expect(atomicRetry.dispatchSelector).toEqual({ key: 'id', value: 'continue' });
  expect(relational).not.toHaveProperty('dispatchSelector');
});

test('projects an out-of-range index miss onto target evidence with its typed failure reason', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      identifier: 'not-now',
      label: 'Not Now',
      rect: { x: 20, y: 700, width: 120, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      identifier: 'not-now',
      label: 'Not Now',
      rect: { x: 20, y: 760, width: 120, height: 44 },
    },
  ]);

  const miss = resolveTypedMaestroTarget({
    context: { generation: 3, env: {} },
    snapshot,
    platform: 'ios',
    query: { selector: { id: 'not-now', index: 2 }, purpose: 'tap', timeoutMs: 0 },
  });

  expect(miss).toMatchObject({
    generation: 3,
    matched: true,
    visible: true,
    candidateCount: 2,
    failureReason: 'index-out-of-range',
  });
  expect(miss).not.toHaveProperty('rect');
});

test('matches iOS Maestro ids on semantic nodes suppressed from interactive presentation', async () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Other',
      kind: resolveSnapshotRole({ type: 'Other' }),
      identifier: 'inert-title',
      rect: { x: 20, y: 100, width: 180, height: 32 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      kind: resolveSnapshotRole({ type: 'StaticText' }),
      label: 'Inert surface',
      rect: { x: 20, y: 100, width: 180, height: 32 },
    },
  ]);

  await expect(
    observeTypedMaestroCondition({
      condition: { kind: 'visible', selector: { id: 'inert-title' } },
      timeoutMs: 0,
      context: { generation: 0, env: {} },
      snapshot: async () => snapshot,
      dependencies: makeDependencies(),
      platform: 'ios',
    }),
  ).resolves.toMatchObject({ matched: true, visible: true, candidateCount: 1, ref: 'e2' });
});

test('matches Maestro text against an accessibility value that differs from the label', async () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Slider',
      kind: resolveSnapshotRole({ type: 'Slider' }),
      identifier: 'volume-slider',
      label: 'Volume',
      value: '50%',
      rect: { x: 20, y: 100, width: 300, height: 32 },
    },
  ]);
  const observe = (selector: { text: string } | { id: string }) =>
    observeTypedMaestroCondition({
      condition: { kind: 'visible', selector },
      timeoutMs: 0,
      context: { generation: 0, env: {} },
      snapshot: async () => snapshot,
      dependencies: makeDependencies(),
      platform: 'ios',
    });

  for (const selector of [{ text: '50%' }, { text: 'Volume' }, { id: 'volume-slider' }]) {
    await expect(observe(selector)).resolves.toMatchObject({ matched: true, ref: 'e2' });
  }
});

test('assertVisible and tapOn select a node by accessibility value and trimmed label', async () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Slider',
      kind: resolveSnapshotRole({ type: 'Slider' }),
      identifier: 'volume-slider',
      label: ' Volume ',
      value: '50%',
      rect: { x: 20, y: 100, width: 300, height: 32 },
    },
  ]);
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      if (request.command === 'snapshot') return { ok: true, data: snapshot };
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  const flow = inspectMaestroFlow(
    [
      'appId: com.example.app',
      '---',
      '- assertVisible:',
      '    text: 50%',
      '- tapOn:',
      '    text: 50%',
      '- assertVisible:',
      String.raw`    text: Vol\w+`,
    ].join('\n'),
    '/flows/value.yaml',
  );

  const result = await executeMaestroFlow(flow, port, { readSource: noMaestroIncludeSources });

  expect(result).toMatchObject({ ok: true, replayed: 3 });
  expect(requests.some((request) => request.command !== 'snapshot')).toBe(true);
});

test('reports iOS Maestro evidence refs in semantic snapshot space after earlier suppression', async () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    { index: 1, parentIndex: 0, type: 'Other', identifier: 'discarded-wrapper' },
    {
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      kind: resolveSnapshotRole({ type: 'StaticText' }),
      label: 'Earlier content',
      rect: { x: 20, y: 40, width: 180, height: 32 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Other',
      kind: resolveSnapshotRole({ type: 'Other' }),
      identifier: 'target-wrapper',
      rect: { x: 20, y: 100, width: 180, height: 32 },
    },
    {
      index: 4,
      parentIndex: 3,
      type: 'StaticText',
      kind: resolveSnapshotRole({ type: 'StaticText' }),
      label: 'Target content',
      rect: { x: 20, y: 100, width: 180, height: 32 },
    },
  ]);

  await expect(
    observeTypedMaestroCondition({
      condition: { kind: 'visible', selector: { id: 'target-wrapper' } },
      timeoutMs: 0,
      context: { generation: 0, env: {} },
      snapshot: async () => snapshot,
      dependencies: makeDependencies(),
      platform: 'ios',
    }),
  ).resolves.toMatchObject({ matched: true, visible: true, candidateCount: 1, ref: 'e4' });
});

test('compares snapshots before sleeping and captures once beyond a zero settle budget', async () => {
  const clock = { value: 0 };
  const captures = [
    {
      createdAt: 1,
      nodes: [
        {
          ref: '@e1',
          index: 0,
          type: 'Text',
          kind: resolveSnapshotRole({ type: 'Text' }),
          value: 'moving',
        },
      ],
    },
    {
      createdAt: 2,
      nodes: [
        {
          ref: '@e1',
          index: 0,
          type: 'Text',
          kind: resolveSnapshotRole({ type: 'Text' }),
          value: 'settled',
        },
      ],
    },
  ];
  let captureIndex = 0;

  const result = await waitForTypedSnapshotStability({
    timeoutMs: 0,
    context: { generation: 0, env: {} },
    snapshot: async () => captures[Math.min(captureIndex++, captures.length - 1)]!,
    dependencies: {
      now: () => clock.value,
      sleep: async () => {
        throw new Error('zero-budget settling must not sleep');
      },
    },
  });

  expect(captureIndex).toBe(2);
  expect(result.snapshot.nodes[0]?.value).toBe('settled');
});

test('reports which exit the stability loop took', async () => {
  const clock = { value: 0 };

  const latched = await waitForTypedSnapshotStability({
    timeoutMs: 1_000,
    context: { generation: 0, env: {} },
    snapshot: async () => makeSnapshot([{ index: 0, type: 'Text', value: 'stable' }]),
    dependencies: makeDependencies(clock),
  });
  expect(latched.settled).toBe(true);

  let value = 0;
  const exhausted = await waitForTypedSnapshotStability({
    timeoutMs: 1_000,
    context: { generation: 0, env: {} },
    snapshot: async () => makeSnapshot([{ index: 0, type: 'Text', value: `moving ${++value}` }]),
    dependencies: makeDependencies(clock),
  });
  expect(exhausted.settled).toBe(false);
});

test('confirms an unchanged hierarchy across one polling interval', async () => {
  const clock = { value: 0 };
  let captures = 0;

  await waitForTypedSnapshotStability({
    timeoutMs: 1_000,
    context: { generation: 0, env: {} },
    snapshot: async () => {
      captures += 1;
      return makeSnapshot([{ index: 0, type: 'Text', value: 'stable' }]);
    },
    dependencies: makeDependencies(clock),
  });

  expect(captures).toBe(2);
  expect(clock.value).toBe(MAESTRO_OBSERVATION_POLL_MS);
});

test('canonicalizes rect key order before comparing snapshot signatures', () => {
  const first = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      rect: { x: 10, y: 20, width: 100, height: 40 },
    },
  ]);
  const second = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      rect: { height: 40, width: 100, y: 20, x: 10 },
    },
  ]);

  expect(maestroSnapshotSignature(first)).toBe(maestroSnapshotSignature(second));
});

test('canonicalizes node enumeration order before comparing snapshot signatures', () => {
  const first = makeSnapshot([
    { index: 0, type: 'Window', label: 'Root' },
    { index: 1, parentIndex: 0, type: 'Button', label: 'Continue' },
  ]);
  const second = makeSnapshot([...first.nodes].reverse());

  expect(maestroSnapshotSignature(first)).toBe(maestroSnapshotSignature(second));
});

test('compares truncated rect edges like Maestro hierarchy bounds', () => {
  const first = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      rect: { x: 10.9, y: 20.9, width: 99.2, height: 39.2 },
    },
  ]);
  const second = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      rect: { x: 10.1, y: 20.1, width: 100.8, height: 40.8 },
    },
  ]);

  expect(maestroSnapshotSignature(first)).toBe(maestroSnapshotSignature(second));
});

test('distinguishes subpixel rects whose truncated right or bottom edge changes', () => {
  const first = makeSnapshot([
    {
      index: 0,
      rect: { x: 10.49, y: 20.49, width: 100.49, height: 40.49 },
    },
  ]);
  const second = makeSnapshot([
    {
      index: 0,
      rect: { x: 10.51, y: 20.51, width: 100.51, height: 40.51 },
    },
  ]);

  expect(maestroSnapshotSignature(first)).not.toBe(maestroSnapshotSignature(second));
});

test('normalizes absent attributes like Maestro iOS hierarchy mapping', () => {
  const first = makeSnapshot([{ index: 0 }]);
  const second = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      identifier: '',
      label: '',
      value: '',
      enabled: false,
      selected: false,
      focused: false,
      checked: false,
    },
  ]);

  expect(maestroSnapshotSignature(first)).toBe(maestroSnapshotSignature(second));
});

test('a checked-only flip changes the snapshot signature', () => {
  // An Android switch tapped on: nothing about it moves or renames, only `checked` flips. The
  // same signature before and after would read the tap as a no-op and retap it off again.
  const off = makeSnapshot([
    { index: 0, type: 'android.widget.Switch', label: 'Wi-Fi', checked: false },
  ]);
  const on = makeSnapshot([
    { index: 0, type: 'android.widget.Switch', label: 'Wi-Fi', checked: true },
  ]);

  expect(maestroSnapshotSignature(off)).not.toBe(maestroSnapshotSignature(on));
});

test('excludes agent-device presentation metadata from Maestro hierarchy signatures', () => {
  const first = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      hittable: false,
      hiddenContentBelow: true,
      interactionBlocked: 'covered',
      presentationHints: ['overlay'],
      rect: { x: 10, y: 20, width: 100, height: 40 },
    },
  ]);
  const second = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      kind: resolveSnapshotRole({ type: 'Button' }),
      label: 'Continue',
      hittable: true,
      hiddenContentAbove: true,
      visibleToUser: true,
      rect: { x: 10, y: 20, width: 100, height: 40 },
    },
  ]);

  expect(maestroSnapshotSignature(first)).toBe(maestroSnapshotSignature(second));
});

test('assertVisible and assertNotVisible scope duplicate matching children by childOf ancestor', async () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Text',
      kind: resolveSnapshotRole({ type: 'Text' }),
      identifier: 'parent_id_1',
      label: 'parent_id_1',
      rect: { x: 20, y: 40, width: 120, height: 44 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Text',
      kind: resolveSnapshotRole({ type: 'Text' }),
      identifier: 'child_id',
      label: 'child_id',
      rect: { x: 24, y: 44, width: 112, height: 40 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Text',
      kind: resolveSnapshotRole({ type: 'Text' }),
      identifier: 'parent_id_3',
      label: 'parent_id_3',
      rect: { x: 20, y: 200, width: 120, height: 44 },
    },
    {
      index: 4,
      parentIndex: 0,
      type: 'Text',
      kind: resolveSnapshotRole({ type: 'Text' }),
      identifier: 'child_id',
      label: 'child_id',
      rect: { x: 24, y: 300, width: 112, height: 40 },
    },
  ]);

  const port = createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform: 'ios', replayBackend: 'maestro' } }),
    invoke: async (request) => {
      if (request.command === 'snapshot') return { ok: true, data: snapshot };
      return { ok: true, data: {} };
    },
    dependencies: makeDependencies(),
    platform: 'ios',
  });

  const observations: MaestroObservation[] = [];
  const originalObserve = port.observe.bind(port);
  port.observe = async (request) => {
    const result = await originalObserve(request);
    observations.push(result);
    return result;
  };

  const flow = inspectMaestroFlow(
    [
      'appId: com.example.app',
      '---',
      '- assertVisible:',
      '    text: child_id',
      '    childOf:',
      '      text: parent_id_1',
      '- assertNotVisible:',
      '    text: child_id',
      '    childOf:',
      '      text: parent_id_3',
    ].join('\n'),
    '/flows/observation.yaml',
  );

  const result = await executeMaestroFlow(flow, port, { readSource: noMaestroIncludeSources });

  expect(result).toMatchObject({ ok: true, replayed: 2 });
  expect(observations).toHaveLength(2);

  const visible = observations[0]!;
  const notVisible = observations[1]!;
  expect(visible.matched).toBe(true);
  expect(visible.evidence).toMatchObject({
    selector: { text: 'child_id', childOf: { text: 'parent_id_1' } },
    candidateCount: 1,
    visible: true,
    ref: 'e3',
  });

  expect(notVisible.matched).toBe(true);
  expect(notVisible.evidence).toMatchObject({
    selector: { text: 'child_id', childOf: { text: 'parent_id_3' } },
    candidateCount: 0,
    visible: false,
  });
});
