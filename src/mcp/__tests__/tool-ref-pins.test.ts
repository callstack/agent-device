import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { createCommandToolExecutor } from '../command-tools.ts';
import type { AuditSnapshotCommandResult } from '@agent-device/contracts/capture';
import { createToolRefPinStore } from '../tool-ref-pins.ts';

function makeStore() {
  return createToolRefPinStore();
}

test('ref-pin store keeps per-ref provenance across snapshot and find captures', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult('find', { ref: '@e5', refsGeneration: 500013 }, undefined, 'demo');

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e37' }, undefined);
  assert.deepEqual(pinned, {
    session: 'demo',
    ref: '@e37-s500012',
  });
});

test('ref-pin store pins the find-issued ref to the find generation', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult('find', { ref: '@e5', refsGeneration: 500013 }, undefined, 'demo');

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e5' }, undefined);
  assert.deepEqual(pinned, {
    session: 'demo',
    ref: '@e5-s500013',
  });
});

test('ref-pin store pins every listed ref from a find list response', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'find',
    {
      matches: [
        { ref: '@e5', node: { ref: 'e5', type: 'button', label: 'Add' } },
        { ref: '@e9', node: { ref: 'e9', type: 'cell', label: 'Add another account' } },
      ],
      refsGeneration: 500014,
    },
    undefined,
    'demo',
  );

  const first = pins.pinInput('press', { session: 'demo', ref: '@e5' }, undefined);
  const second = pins.pinInput('press', { session: 'demo', ref: '@e9' }, undefined);

  assert.deepEqual(first, { session: 'demo', ref: '@e5-s500014' });
  assert.deepEqual(second, { session: 'demo', ref: '@e9-s500014' });
});

test('ref-pin store pins ambiguous mutation candidates issued by an error', () => {
  const pins = makeStore();

  pins.mergeErrorDetails(
    {
      matches: 2,
      candidates: ['@e2 [button] "Team Standup"', '@e5 [cell] "Team Standup"'],
      refsGeneration: 500014,
    },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e5' }, undefined);
  assert.deepEqual(pinned, {
    session: 'demo',
    ref: '@e5-s500014',
  });
});

test('ref-pin store pins wait refs and get targets from the per-ref map', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'demo',
  );

  const wait = pins.pinInput('wait', { session: 'demo', ref: '@e2' }, undefined);
  const get = pins.pinInput('get', { session: 'demo', format: 'text', ref: '@e37' }, undefined);

  assert.deepEqual(wait, { session: 'demo', ref: '@e2-s500012' });
  assert.deepEqual(get, {
    session: 'demo',
    format: 'text',
    ref: '@e37-s500012',
  });
});

test('ref-pin store merges digest-level snapshot refs too', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodeCount: 1, refs: [{ ref: 'e9', label: 'Continue' }], refsGeneration: 41 },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e9' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e9-s41' });
});

// --- #1101 --settle: interaction responses re-pin from the settled diff ---

test('ref-pin store merges per-ref pins from a settle response diff', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'press',
    {
      ref: 'e2',
      settle: {
        settled: true,
        waitedMs: 60,
        captures: 2,
        quietMs: 25,
        timeoutMs: 2000,
        refsGeneration: 8,
        diff: {
          summary: { additions: 1, removals: 1, unchanged: 1 },
          lines: [
            { kind: 'removed', text: '@e2 [button] "Continue"' },
            { kind: 'added', text: '@e4 [text] "Welcome!"', ref: 'e4' },
          ],
        },
      },
    },
    undefined,
    'demo',
  );

  const first = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  const second = pins.pinInput('press', { session: 'demo', ref: '@e4' }, undefined);
  const untouched = pins.pinInput(
    'get',
    { session: 'demo', format: 'text', ref: '@e37' },
    undefined,
  );

  assert.deepEqual(first, { session: 'demo', ref: '@e2-s7' });
  assert.deepEqual(second, { session: 'demo', ref: '@e4-s8' });
  assert.deepEqual(untouched, {
    session: 'demo',
    format: 'text',
    ref: '@e37-s7',
  });
});

test('ref-pin store merges digest-level settled refs too', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'press',
    {
      ref: 'e2',
      settle: {
        settled: true,
        waitedMs: 2000,
        captures: 7,
        quietMs: 25,
        timeoutMs: 2000,
        refsGeneration: 9,
        refs: [{ ref: 'e4' }],
        diff: {
          summary: { additions: 1, removals: 1, unchanged: 1 },
        },
      },
    },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e4' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e4-s9' });
});

test('ref-pin store merges per-ref pins from a settle response unchanged-interactive tail', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'press',
    {
      ref: 'e2',
      settle: {
        settled: true,
        waitedMs: 60,
        captures: 2,
        quietMs: 25,
        timeoutMs: 2000,
        refsGeneration: 9,
        diff: {
          summary: { additions: 0, removals: 1, unchanged: 1 },
          lines: [{ kind: 'removed', text: '@e2 [button] "OK"' }],
        },
        tail: [{ ref: 'e1', role: 'button', label: 'Continue' }],
      },
    },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e1' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e1-s9' });
});

test('ref-pin store leaves pins untouched for plain interaction responses', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult('press', { ref: 'e2', x: 10, y: 20 }, undefined, 'demo');

  const first = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  const second = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);

  assert.deepEqual(first, { session: 'demo', ref: '@e2-s7' });
  assert.deepEqual(second, { session: 'demo', ref: '@e2-s7' });
});

// --- ADR 0012 decision 2: resolution diagnostics are never ref-issued/pinned ---

test('ref-pin store never pins resolution.winnerDiagnostic/alternatives', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e3' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'press',
    {
      ref: 'e2',
      resolution: {
        source: 'runtime',
        phase: 'pre-action',
        kind: 'disambiguated',
        matchCount: 2,
        winnerDiagnostic: { diagnosticRef: 'diag-e2', role: 'button', label: 'Profile' },
        tiebreak: 'visible',
        alternatives: [{ diagnosticRef: 'diag-e3', role: 'button', label: 'Profile' }],
      },
    },
    undefined,
    'demo',
  );

  const e2 = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  const e3 = pins.pinInput('press', { session: 'demo', ref: '@e3' }, undefined);
  const diag = pins.pinInput('press', { session: 'demo', ref: '@diag-e3' }, undefined);

  assert.deepEqual(e2, { session: 'demo', ref: '@e2-s7' });
  assert.deepEqual(e3, { session: 'demo', ref: '@e3-s7' });
  assert.deepEqual(diag, { session: 'demo', ref: '@diag-e3' });
});

test('ref-pin store passes never-issued refs through unpinned', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e99' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e99' });
});

test('ref-pin store passes refs through unpinned when the scope has no history', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'other',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e2' });
});

test('ref-pin store scopes by state dir so same-named sessions never cross-pollinate', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 500012 },
    '/state/a',
    'demo',
  );

  const otherState = pins.pinInput(
    'press',
    { session: 'demo', stateDir: '/state/b', ref: '@e2' },
    '/state/b',
  );
  const originalState = pins.pinInput(
    'press',
    { session: 'demo', stateDir: '/state/a', ref: '@e2' },
    '/state/a',
  );

  assert.deepEqual(otherState, {
    session: 'demo',
    stateDir: '/state/b',
    ref: '@e2',
  });
  assert.deepEqual(originalState, {
    session: 'demo',
    stateDir: '/state/a',
    ref: '@e2-s500012',
  });
});

test('ref-pin store clears the whole scope when a ref-issuing response stops carrying a generation', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 4 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e2' });
});

test('ref-pin store never rewrites refs that already carry a suffix and never pins non-@ refs', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 500012 },
    undefined,
    'demo',
  );

  const alreadyPinned = pins.pinInput('press', { session: 'demo', ref: '@e2-s3' }, undefined);
  const missingAt = pins.pinInput('press', { session: 'demo', ref: 'e2' }, undefined);

  assert.deepEqual(alreadyPinned, { session: 'demo', ref: '@e2-s3' });
  assert.deepEqual(missingAt, { session: 'demo', ref: 'e2' });
});

test('ref-pin store bounds retained pins per scope', () => {
  const pins = makeStore();

  const nodes = [];
  for (let i = 0; i < 1002; i++) {
    nodes.push({ ref: `e${i}` });
  }
  pins.mergeCommandResult('snapshot', { nodes, refsGeneration: 1 }, undefined, 'demo');

  const first = pins.pinInput('press', { session: 'demo', ref: '@e0' }, undefined);
  const last = pins.pinInput('press', { session: 'demo', ref: '@e1001' }, undefined);

  assert.deepEqual(first, { session: 'demo', ref: '@e0' });
  assert.deepEqual(last, { session: 'demo', ref: '@e1001-s1' });
});

// --- ADR 0012 migration step 2: replay divergence is a ref-issuing error ---

function replayDivergenceDetails(): Record<string, unknown> {
  return {
    step: 2,
    action: 'click',
    divergence: {
      version: 1,
      kind: 'action-failure',
      step: { index: 2, source: { path: '/tmp/flow.ad', line: 2 } },
      action: 'click "Save"',
      cause: { code: 'COMMAND_FAILED', message: 'not hittable' },
      screen: {
        state: 'available',
        refsGeneration: 12,
        refs: [{ ref: 'e5', role: 'button', label: 'Save' }],
      },
      suggestions: [
        { selector: 'id="save"', basis: 'id', ref: 'e5', role: 'button', label: 'Save' },
      ],
      suggestionCount: 1,
      resume: { allowed: false, reason: 'resume not yet supported' },
      repairHint: 'record-and-heal',
    },
  };
}

test('ref-pin store merges divergence screen refs and pins them for later inputs', () => {
  const pins = makeStore();

  pins.mergeErrorDetails(replayDivergenceDetails(), undefined, 'demo');

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e5' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e5-s12' });
});

test('ref-pin store leaves existing pins untouched for an error without a divergence', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeErrorDetails({ code: 'INVALID_ARGS', message: 'bad selector' }, undefined, 'demo');

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e2-s7' });
});

test('ref-pin store leaves existing pins untouched for a mutating find without refsGeneration', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult('find', { ref: '@e2' }, undefined, 'demo');

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e2-s7' });
});

test('ref-pin store pins audit finding and screen-reader order refs to the audit generation and keeps other pins', () => {
  const pins = makeStore();
  const checks = { snapshot: 'complete' } as const;

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'audit',
    {
      findings: [
        { kind: 'missing-name', severity: 'warning', ref: '@e2', role: 'button' },
        {
          source: 'native',
          kind: 'native',
          severity: 'warning',
          platform: 'ios',
          auditType: 'contrast',
          description: 'Low contrast',
          ref: '@e3',
          role: 'button',
          label: 'Save',
        },
      ],
      guidance: {
        'missing-name':
          'Set an accessibility label (iOS accessibilityLabel, Android contentDescription, React Native accessibilityLabel).',
      },
      checks,
      limitations: [],
      screenReaderOrder: { estimatedFrom: 'talkback-16.2', windows: [{ refs: ['@e5'] }] },
      refsGeneration: 9,
    } satisfies AuditSnapshotCommandResult,
    undefined,
    'demo',
  );

  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined), {
    session: 'demo',
    ref: '@e2-s9',
  });
  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e3' }, undefined), {
    session: 'demo',
    ref: '@e3-s9',
  });
  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e5' }, undefined), {
    session: 'demo',
    ref: '@e5-s9',
  });
  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e37' }, undefined), {
    session: 'demo',
    ref: '@e37-s7',
  });
});

test('ref-pin store leaves pins untouched for an audit without findings', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'audit',
    {
      findings: [],
      guidance: {},
      checks: { snapshot: 'complete' },
      limitations: [],
    } satisfies AuditSnapshotCommandResult,
    undefined,
    'demo',
  );

  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined), {
    session: 'demo',
    ref: '@e2-s7',
  });
});

// --- #1638: the generic-route settle commands pin on identical terms ---

test('ref-pin store merges per-ref pins from a scroll settle diff', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }, { ref: 'e37' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'scroll',
    {
      direction: 'down',
      message: 'Scrolled down',
      settle: {
        settled: true,
        waitedMs: 800,
        captures: 3,
        quietMs: 500,
        timeoutMs: 10_000,
        refsGeneration: 8,
        diff: {
          summary: { additions: 1, removals: 1, unchanged: 1 },
          lines: [
            { kind: 'removed', text: '@e2 [cell] "General"' },
            { kind: 'added', text: '@e4 [cell] "Developer"', ref: 'e4' },
          ],
        },
      },
    },
    undefined,
    'demo',
  );

  // The scrolled-in ref pins at the settle generation; a ref the settle never
  // republished keeps its older snapshot pin, so the daemon still warns on it.
  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e4' }, undefined), {
    session: 'demo',
    ref: '@e4-s8',
  });
  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e37' }, undefined), {
    session: 'demo',
    ref: '@e37-s7',
  });
});

test('ref-pin store merges per-ref pins from a back settle tail', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'back',
    {
      action: 'back',
      mode: 'in-app',
      message: 'Back',
      settle: {
        settled: true,
        waitedMs: 770,
        captures: 3,
        quietMs: 500,
        timeoutMs: 10_000,
        refsGeneration: 12,
        diff: { summary: { additions: 0, removals: 2, unchanged: 3 }, lines: [] },
        tail: [{ ref: 'e6', role: 'cell', label: 'Camera' }],
      },
    },
    undefined,
    'demo',
  );

  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e6' }, undefined), {
    session: 'demo',
    ref: '@e6-s12',
  });
});

test('ref-pin store leaves pins untouched for a scroll with no settle payload', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e2' }], truncated: false, refsGeneration: 7 },
    undefined,
    'demo',
  );
  pins.mergeCommandResult(
    'scroll',
    { direction: 'down', message: 'Scrolled down' },
    undefined,
    'demo',
  );

  assert.deepEqual(pins.pinInput('press', { session: 'demo', ref: '@e2' }, undefined), {
    session: 'demo',
    ref: '@e2-s7',
  });
});

test('ref-pin store pins every member of a comma-separated ref plan from one snapshot', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    {
      nodes: [{ ref: 'e13' }, { ref: 'e14' }, { ref: 'e15' }, { ref: 'e16' }],
      truncated: false,
      refsGeneration: 500020,
    },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e13,@e14,@e15,@e16' }, undefined);
  assert.deepEqual(pinned, {
    session: 'demo',
    ref: '@e13-s500020,@e14-s500020,@e15-s500020,@e16-s500020',
  });
});

test('ref-pin store pins a repeated plan member twice and leaves unknown members bare', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e1' }, { ref: 'e2' }], truncated: false, refsGeneration: 6 },
    undefined,
    'demo',
  );

  const repeated = pins.pinInput('press', { session: 'demo', ref: '@e1,@e2,@e1' }, undefined);
  assert.deepEqual(repeated, { session: 'demo', ref: '@e1-s6,@e2-s6,@e1-s6' });

  const unknownMember = pins.pinInput('press', { session: 'demo', ref: '@e1,@e99' }, undefined);
  assert.deepEqual(unknownMember, { session: 'demo', ref: '@e1-s6,@e99' });
});

test('ref-pin store pins the unpinned members of a partly pinned plan', () => {
  const pins = makeStore();

  pins.mergeCommandResult(
    'snapshot',
    { nodes: [{ ref: 'e13' }, { ref: 'e14' }], truncated: false, refsGeneration: 500021 },
    undefined,
    'demo',
  );

  const pinned = pins.pinInput('press', { session: 'demo', ref: '@e13-s4,@e14' }, undefined);
  assert.deepEqual(pinned, { session: 'demo', ref: '@e13-s4,@e14-s500021' });
});

test('MCP preserves pins for Android observations and merges refs from iOS observations', async () => {
  const calls: Array<{ name: string; input: unknown }> = [];
  const executor = createCommandToolExecutor({
    createClient: () => ({}) as AgentDeviceClient,
    runCommand: async (_client, name, input) => {
      calls.push({ name, input });
      if (name === 'snapshot') {
        if (input.observeOnly === true && input.platform === 'android') {
          return { nodes: [{ index: 0, depth: 0, type: 'Button', label: 'Continue' }] };
        }
        return { nodes: [{ ref: 'e2' }], refsGeneration: 9 };
      }
      return { message: 'Tapped @e2 (10, 20)' };
    },
  });

  await executor.execute('snapshot', { session: 'android-demo' });
  const androidObservation = await executor.execute('snapshot', {
    session: 'android-demo',
    platform: 'android',
    serial: 'emulator-5554',
    observeOnly: true,
  });
  assert.equal(androidObservation.isError, false);
  await executor.execute('press', { session: 'android-demo', ref: '@e2' });
  assert.deepEqual(calls[2], {
    name: 'press',
    input: { session: 'android-demo', ref: '@e2-s9' },
  });

  const iosObservation = await executor.execute('snapshot', {
    session: 'ios-demo',
    platform: 'ios',
    observeOnly: true,
  });
  assert.equal(iosObservation.isError, false);
  await executor.execute('press', { session: 'ios-demo', ref: '@e2' });
  assert.deepEqual(calls[4], {
    name: 'press',
    input: { session: 'ios-demo', ref: '@e2-s9' },
  });
});
