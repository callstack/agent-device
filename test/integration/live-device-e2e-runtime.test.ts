import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { mkdtempForTestSync } from '@agent-device/test-kit';
import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { AppError } from '@agent-device/kernel/errors';
import { writeSnapshotEvidence } from './android-emulator-e2e/snapshot-evidence.ts';
import { cliJsonFailureResult, type CliJsonResult } from './cli-json.ts';
import {
  ABSORBED_MISS_MARKER,
  createLiveDeviceContext,
  createLiveDeviceHarness,
} from './live-device-e2e/runtime.ts';

function fixture(options: { captureThrows?: boolean; deviceEvidence?: string } = {}) {
  const context = createLiveDeviceContext<string>({
    artifactRoot: mkdtempForTestSync('scenario-failure-evidence-'),
    session: 'owned-fixture',
  });
  const calls: string[][] = [];
  let reports = 0;
  const harness = createLiveDeviceHarness<typeof context, string>({
    behaviorsForScenario: () => [],
    commandsForScenario: () => [],
    commonFlags: (current, args) => [...args, '--session', current.session, '--json'],
    runCli: async (args): Promise<CliJsonResult> => {
      calls.push(args);
      if (args[0] === 'screenshot' || args[0] === 'snapshot') {
        if (options.captureThrows) throw new Error('capture unavailable');
        if (args[0] === 'screenshot') fs.writeFileSync(args[1]!, 'fixture-png');
        return { status: 0, stdout: '', stderr: '', json: { success: true, data: { nodes: [] } } };
      }
      return { status: 1, stdout: '', stderr: '', json: { success: false } };
    },
    ...(options.deviceEvidence === undefined
      ? {}
      : { deviceEvidence: async () => options.deviceEvidence }),
    writeCoverageReport: () => {
      reports += 1;
    },
  });
  return { context, harness, calls, reports: () => reports };
}

test('a scenario assertion after allowed misses captures evidence before caller cleanup', async () => {
  const { context, harness, calls, reports } = fixture();
  const failure = new assert.AssertionError({ message: 'canary never became visible' });
  await assert.rejects(
    harness.runScenario(context, {
      id: 'visibility',
      run: async () => {
        await harness.runStep(context, 'probe', ['is', 'visible', 'id="canary"'], {
          allowFailure: true,
        });
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );

  assert.deepEqual(
    calls.map((args) => args[0]),
    ['is', 'screenshot', 'snapshot'],
  );
  for (const args of calls)
    assert.deepEqual(args.slice(-3), ['--session', 'owned-fixture', '--json']);
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step-1.png')));
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step-1-snapshot.json')));
  const report = fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8');
  assert.match(report, /scenario: visibility/);
  assert.match(report, /canary never became visible/);
  assert.match(report, /failed-step-1-snapshot.json/);
  assert.deepEqual(context.completedScenarios, []);
  assert.equal(reports(), 1);
});

test('a caller-owned cleanup failure captures evidence without reissuing the command', async () => {
  const { context, harness, calls } = fixture();
  context.currentScenario = 'cleanup';
  const result = await harness.runStep(context, 'close session', ['close'], { allowFailure: true });
  assert.equal(result.status, 1);
  await harness.recordFailure(context, new Error('close session exhausted its retry budget'));

  assert.deepEqual(
    calls.map((args) => args[0]),
    ['close', 'screenshot', 'snapshot'],
  );
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step-1.png')));
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step-1-snapshot.json')));
  const report = fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8');
  assert.match(report, /close session exhausted its retry budget/);
  assert.match(report, /scenario: cleanup/);
});

test('a scenario assertion before any command also captures evidence', async () => {
  const { context, harness, calls } = fixture();
  const failure = new Error('fixture assertion');
  await assert.rejects(
    harness.runScenario(context, {
      id: 'assertion',
      run: async () => {
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['screenshot', 'snapshot'],
  );
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step-0-snapshot.json')));
});

test('scenario failure includes platform-owned device evidence', async () => {
  const { context, harness } = fixture({ deviceEvidence: 'fixture process exited' });
  const failure = new Error('missing canary');
  await assert.rejects(
    harness.runScenario(context, {
      id: 'device-facts',
      run: async () => {
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );
  const devicePath = path.join(context.artifactDir, 'failed-step-0-device.txt');
  assert.equal(fs.readFileSync(devicePath, 'utf8'), 'fixture process exited');
  assert.match(
    fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8'),
    /failed-step-0-device\.txt/,
  );
});

test('an already captured command failure is not captured again by its scenario', async () => {
  const { context, harness, calls } = fixture();
  await assert.rejects(
    harness.runScenario(context, {
      id: 'command',
      run: async () => {
        await harness.runStep(context, 'read canary', ['get', 'text', 'id="canary"']);
      },
    }),
    /step: read canary/,
  );
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['get', 'screenshot', 'snapshot'],
  );
  assert.match(
    fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8'),
    /step: read canary/,
  );
});

test('failed capture preserves the scenario error and still writes coverage', async () => {
  const { context, harness, calls, reports } = fixture({ captureThrows: true });
  const failure = new Error('original assertion');
  await assert.rejects(
    harness.runScenario(context, {
      id: 'capture-failure',
      run: async () => {
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(
    calls.map((args) => args[0]),
    ['screenshot', 'snapshot'],
  );
  assert.equal(reports(), 1);
  assert.match(
    fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8'),
    /capture failed/,
  );
});

test('a successful scenario has no diagnostic capture', async () => {
  const { context, harness, calls, reports } = fixture();
  await harness.runScenario(context, { id: 'success', run: async () => undefined });
  assert.deepEqual(calls, []);
  assert.deepEqual(context.completedScenarios, ['success']);
  assert.equal(reports(), 1);
  assert.equal(fs.existsSync(path.join(context.artifactDir, 'failed-step.txt')), false);
});

// #2491: the lane re-issues one step whose own typed miss says observation was prevented, so a
// single runner restart costs a repeat of the wait instead of the job. The classifier is injected
// so these cases pin the harness mechanism, and `live-step-retry-policy.ts`'s tests pin the
// verdicts the iOS lane feeds it.

function reissueFixture(options: {
  /** Statuses served per issue of the step; the last one repeats. */
  statuses: number[];
  /** The failed response served for a non-zero status. */
  failure?: CliJsonResult;
}) {
  const context = createLiveDeviceContext<string>({
    artifactRoot: mkdtempForTestSync('step-reissue-'),
    session: 'owned-fixture',
  });
  const calls: string[][] = [];
  let issues = 0;
  const harness = createLiveDeviceHarness<typeof context, string>({
    behaviorsForScenario: () => [],
    commandsForScenario: () => [],
    commonFlags: (_current, args) => [...args, '--json'],
    runCli: async (args): Promise<CliJsonResult> => {
      calls.push(args);
      if (args[0] === 'screenshot' || args[0] === 'snapshot') {
        if (args[0] === 'screenshot') fs.writeFileSync(args[1]!, 'fixture-png');
        return { status: 0, stdout: '', stderr: '', json: { success: true, data: { nodes: [] } } };
      }
      issues += 1;
      const status = options.statuses[Math.min(issues, options.statuses.length) - 1]!;
      if (status === 0) return { status: 0, stdout: '', stderr: '', json: { success: true } };
      return (
        options.failure ?? {
          status: 1,
          stdout: '',
          stderr: '',
          json: { error: { code: 'COMMAND_FAILED', details: { reason: 'wait_stub' } } },
        }
      );
    },
    writeCoverageReport: () => {},
  });
  return { context, harness, calls };
}

/** Captures the absorbed-miss lines the harness writes to stderr during one test. */
function captureAbsorbedMissLines(t: TestContext): unknown[] {
  const payloads: unknown[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith(`${ABSORBED_MISS_MARKER} `)) {
        payloads.push(JSON.parse(line.slice(ABSORBED_MISS_MARKER.length + 1)));
      }
    }
    return true;
  });
  return payloads;
}

const RUNNER_RESTART_MISS = cliJsonFailureResult(
  new AppError('COMMAND_FAILED', 'runner restart consumed the wait', {
    reason: WAIT_REASONS.runnerRestartExhausted.reason,
    retriable: true,
  }),
);

test('an observation-prevented miss re-issues the step once and the step passes', async (t) => {
  const absorbed = captureAbsorbedMissLines(t);
  let classified = 0;
  const { context, harness, calls } = reissueFixture({ statuses: [1, 0] });
  const result = await harness.runStep(context, 'wait for text', ['wait', 'text', 'Home'], {
    reattemptInfrastructureMiss: () => {
      classified += 1;
      return true;
    },
  });
  assert.equal(result.status, 0);
  assert.equal(classified, 1);
  assert.equal(calls.filter((args) => args[0] === 'wait').length, 2);
  assert.deepEqual(
    context.stepHistory
      .filter((record) => record.commandName === 'wait')
      .map((record) => [record.step, record.status, record.accepted]),
    [
      ['wait for text', 1, false],
      ['wait for text (re-issue after observation-prevented miss)', 0, true],
    ],
  );
  // A miss without a retriable verdict still reports every key, so counts group on a fixed shape.
  assert.deepEqual(absorbed, [
    { reason: 'wait_stub', retriable: null, scenario: 'bootstrap', step: 'wait for text' },
  ]);
});

test('a re-issue that turns the step green reports the absorbed miss by its typed reason', async (t) => {
  const absorbed = captureAbsorbedMissLines(t);
  const { context, harness } = reissueFixture({ statuses: [1, 0], failure: RUNNER_RESTART_MISS });
  context.currentScenario = 'navigation';
  await harness.runStep(context, 'wait for text', ['wait', 'text', 'Home'], {
    reattemptInfrastructureMiss: () => true,
  });
  assert.deepEqual(absorbed, [
    {
      reason: WAIT_REASONS.runnerRestartExhausted.reason,
      retriable: true,
      scenario: 'navigation',
      step: 'wait for text',
    },
  ]);
});

test('no absorbed miss is reported when the step passes first time or the re-issue fails', async (t) => {
  const absorbed = captureAbsorbedMissLines(t);
  const passed = reissueFixture({ statuses: [0], failure: RUNNER_RESTART_MISS });
  await passed.harness.runStep(passed.context, 'wait for text', ['wait', 'text', 'Home'], {
    reattemptInfrastructureMiss: () => true,
  });
  const failed = reissueFixture({ statuses: [1, 1], failure: RUNNER_RESTART_MISS });
  await assert.rejects(
    failed.harness.runStep(failed.context, 'wait for text', ['wait', 'text', 'Home'], {
      reattemptInfrastructureMiss: () => true,
    }),
  );
  assert.deepEqual(absorbed, []);
});

test('a re-issued miss writes no failure evidence; the final issue owns it', async () => {
  const { context, harness, calls } = reissueFixture({ statuses: [1, 1] });
  await assert.rejects(
    harness.runStep(context, 'wait for text', ['wait', 'text', 'Home'], {
      reattemptInfrastructureMiss: () => true,
    }),
    /re-issue after observation-prevented miss/,
  );
  assert.equal(calls.filter((args) => args[0] === 'wait').length, 2);
  // Evidence capture ran once, for the issue the step is judged on, and its report names that
  // issue rather than the one the policy already accepted to repeat.
  assert.equal(calls.filter((args) => args[0] === 'screenshot').length, 1);
  const report = fs.readFileSync(path.join(context.artifactDir, 'failed-step.txt'), 'utf8');
  assert.match(report, /re-issue after observation-prevented miss/);
});

test('a miss the classifier refuses fails at once with the recorded evidence', async () => {
  const { context, harness, calls } = reissueFixture({ statuses: [1] });
  await assert.rejects(
    harness.runStep(context, 'wait for text', ['wait', 'text', 'Home'], {
      reattemptInfrastructureMiss: () => false,
    }),
    /step: wait for text/,
  );
  assert.equal(calls.filter((args) => args[0] === 'wait').length, 1);
  assert.ok(fs.existsSync(path.join(context.artifactDir, 'failed-step.txt')));
});

test('a successful step never consults the re-attribution classifier', async () => {
  let classified = 0;
  const { context, harness, calls } = reissueFixture({ statuses: [0] });
  await harness.runStep(context, 'wait for text', ['wait', 'text', 'Home'], {
    reattemptInfrastructureMiss: () => {
      classified += 1;
      return true;
    },
  });
  assert.equal(classified, 0);
  assert.equal(calls.filter((args) => args[0] === 'wait').length, 1);
});

test('a step with its own allowFailure policy is issued once even when the classifier would retry', async () => {
  const { context, harness, calls } = reissueFixture({ statuses: [1] });
  const result = await harness.runStep(context, 'probe', ['is', 'visible', 'id="canary"'], {
    allowFailure: true,
    reattemptInfrastructureMiss: () => true,
  });
  assert.equal(result.status, 1);
  assert.equal(calls.filter((args) => args[0] === 'is').length, 1);
});

test('a step with expectFailure is issued once even when the classifier would retry', async () => {
  const { context, harness, calls } = reissueFixture({ statuses: [1] });
  await harness.runStep(context, 'refusal', ['capabilities', '--x'], {
    expectFailure: true,
    reattemptInfrastructureMiss: () => true,
  });
  assert.equal(calls.filter((args) => args[0] === 'capabilities').length, 1);
});

test('unwritable artifact output cannot replace the scenario failure', async () => {
  const { context, harness, reports } = fixture();
  fs.renameSync(context.artifactDir, `${context.artifactDir}-moved`);
  const failure = new Error('original failure before artifact I/O');
  await assert.rejects(
    harness.runScenario(context, {
      id: 'write-failure',
      run: async () => {
        throw failure;
      },
    }),
    (error: unknown) => error === failure,
  );
  assert.equal(reports(), 1);
});

test('snapshot evidence write failure preserves the successful issued result', async () => {
  const context = createLiveDeviceContext<string>({
    artifactRoot: mkdtempForTestSync('snapshot-observer-success-'),
    session: 'fixture-session',
  });
  const result: CliJsonResult = {
    status: 0,
    stdout: '',
    stderr: '',
    json: {
      data: {
        androidSnapshot: { backend: 'android-helper', helperTransport: 'persistent-session' },
      },
    },
  };
  let observations = 0;
  let issues = 0;
  const harness = createLiveDeviceHarness<typeof context, string>({
    behaviorsForScenario: () => [],
    commandsForScenario: () => [],
    commonFlags: (_context, args) => [...args],
    runCli: async () => {
      issues++;
      return result;
    },
    writeCoverageReport: () => {},
  });
  const returned = await harness.runStep(context, 'original', ['snapshot', '-i', '--debug'], {
    observeResult: (observed: CliJsonResult) => {
      observations++;
      writeSnapshotEvidence(
        path.join(context.artifactDir, 'missing'),
        'catalog',
        context.session,
        10,
        20,
        observed,
      );
    },
  });
  assert.equal(returned, result);
  assert.equal(returned.status, 0);
  assert.equal(observations, 1);
  assert.equal(issues, 1);
  assert.equal(context.stepHistory[0]?.accepted, true);
});

test('failed original snapshot evidence is written before failure collection and assertion', async () => {
  const context = createLiveDeviceContext<string>({
    artifactRoot: mkdtempForTestSync('snapshot-observer-failure-'),
    session: 'fixture-session',
  });
  const original: CliJsonResult = {
    status: 17,
    stdout: '',
    stderr: '',
    json: {
      data: {
        androidSnapshot: {
          backend: 'android-helper',
          helperTransport: 'instrumentation',
          nodeCount: 268,
        },
        warnings: ['original warning'],
      },
    },
  };
  const followup: CliJsonResult = {
    status: 0,
    stdout: '',
    stderr: '',
    json: { data: { androidSnapshot: { nodeCount: 1 } } },
  };
  const calls: string[] = [];
  const evidencePath = path.join(context.artifactDir, 'snapshot-catalog.json');
  let presentBeforeCollection = false;
  const harness = createLiveDeviceHarness<typeof context, string>({
    behaviorsForScenario: () => [],
    commandsForScenario: () => [],
    commonFlags: (_context, args) => [...args],
    runCli: async (args) => {
      calls.push(args[0]!);
      if (calls.length === 1) return original;
      presentBeforeCollection = fs.existsSync(evidencePath);
      return followup;
    },
    writeCoverageReport: () => {},
  });
  await assert.rejects(
    harness.runStep(context, 'original', ['snapshot', '-i', '--debug'], {
      observeResult: (result: CliJsonResult) =>
        writeSnapshotEvidence(context.artifactDir, 'catalog', context.session, 10, 20, result),
    }),
    (error: unknown) => error instanceof assert.AssertionError,
  );
  assert.deepEqual(calls, ['snapshot', 'screenshot', 'snapshot']);
  assert.equal(presentBeforeCollection, true);
  const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
  assert.equal(evidence.status, 17);
  assert.equal(evidence.session, 'fixture-session');
  assert.deepEqual([evidence.startedAtMs, evidence.finishedAtMs], [10, 20]);
  assert.equal(evidence.androidSnapshot.nodeCount, 268);
  assert.deepEqual(evidence.warnings, ['original warning']);
  assert.equal(context.stepHistory.length, 1);
  assert.equal(context.stepHistory[0]?.accepted, false);
});
