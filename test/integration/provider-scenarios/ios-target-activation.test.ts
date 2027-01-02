import assert from 'node:assert/strict';
import { test } from 'vitest';
import { iosTargetActivationDisclosure } from '@agent-device/contracts/ios-target-activation';
import { assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness } from './harness.ts';
import { createRecordingAppleToolProvider } from './providers.ts';

/**
 * The runner sends the raw `XCApplicationState`: 1 is `notRunning`, 2 is
 * `runningBackgroundSuspended`, 3 is `runningBackground`.
 */
const STOPPED_APP_STAMP = { reason: 'stale_target', priorState: 1 };
const STOPPED_APP = { reason: 'stale_target', priorState: 'notRunning' } as const;
const SUSPENDED_APP_STAMP = { reason: 'stale_target', priorState: 2 };
const BACKGROUND_APP_STAMP = {
  reason: 'bundle_changed',
  priorState: 3,
  otherActiveApplicationPid: 4562,
};
const BACKGROUND_APP = {
  reason: 'bundle_changed',
  priorState: 'runningBackground',
  otherActiveApplicationPid: 4562,
} as const;

const RUNNER_ANSWER = {
  found: true,
  orientation: 'portrait',
  x: 0,
  y: 0,
  x2: 402,
  y2: 874,
  nodes: [
    {
      index: 0,
      type: 'Application',
      label: 'Demo',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Home',
      rect: { x: 10, y: 800, width: 80, height: 40 },
      hittable: true,
    },
  ],
  truncated: false,
};

type Call = (
  command: string,
  positionals: string[],
  flags?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Opens an app, then stamps the runner's answers of each call in order; the last stamp repeats. */
async function withRunnerStamps(
  stamps: readonly (Record<string, unknown> | undefined)[],
  run: (call: Call, commands: readonly string[]) => Promise<void>,
): Promise<void> {
  const tool = createRecordingAppleToolProvider({
    simctl: async (args) => ({
      stdout:
        args[0] === 'list'
          ? JSON.stringify({
              devices: {
                'iOS 18.5': [{ udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id, state: 'Booted' }],
              },
            })
          : '',
      stderr: '',
      exitCode: 0,
    }),
  });
  const commands: string[] = [];
  const daemon = await createProviderScenarioHarness({
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
    appleRunnerProvider: () => ({
      hasLiveSession: () => true,
      runCommand: async (_device, { command }) => {
        const targetActivation = stamps[Math.min(commands.length, stamps.length - 1)];
        commands.push(command);
        return { ...RUNNER_ANSWER, ...(targetActivation ? { targetActivation } : {}) };
      },
    }),
    appleToolProvider: () => tool.provider,
  });
  const selection = { platform: 'ios', udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id } as const;
  const call: Call = async (command, positionals, flags = {}) => {
    commands.splice(0);
    return assertRpcOk(await daemon.callCommand(command, positionals, { ...selection, ...flags }));
  };
  try {
    await call('open', ['com.example.demo']);
    await run(call, commands);
  } finally {
    await daemon.close();
  }
}

const MAY_LAUNCH_COMMANDS: readonly [command: string, positionals: string[]][] = [
  ['press', ['200', '400']],
  ['longpress', ['200', '400']],
  ['scroll', ['down']],
  ['type', ['hello']],
  ['focus', ['200', '400']],
  ['home', []],
  ['orientation', ['portrait']],
  ['app-switcher', []],
  ['keyboard', ['dismiss']],
];

test('Provider-backed integration iOS commands say that they launched a stopped app', async () => {
  await withRunnerStamps([STOPPED_APP_STAMP], async (call) => {
    for (const [command, positionals] of MAY_LAUNCH_COMMANDS) {
      const data = await call(command, positionals);
      assert.deepEqual(data.targetActivation, STOPPED_APP, command);
      assert.deepEqual(data.warnings, [iosTargetActivationDisclosure(STOPPED_APP)], command);
    }
  });
});

test('Provider-backed integration iOS commands say that they brought a background app forward', async () => {
  await withRunnerStamps([BACKGROUND_APP_STAMP], async (call) => {
    for (const [command, positionals] of [
      ['press', ['200', '400']],
      ['wait', ['text', 'Ready']],
    ] as const) {
      const data = await call(command, [...positionals]);
      assert.deepEqual(data.targetActivation, BACKGROUND_APP, command);
      assert.deepEqual(data.warnings, [iosTargetActivationDisclosure(BACKGROUND_APP)], command);
    }
  });
});

test('Provider-backed integration iOS commands stay silent when they repaired nothing', async () => {
  await withRunnerStamps([undefined], async (call) => {
    for (const [command, positionals] of MAY_LAUNCH_COMMANDS) {
      const data = await call(command, positionals);
      assert.equal(data.targetActivation, undefined, command);
      assert.equal(data.warnings, undefined, command);
    }
  });
});

test('Provider-backed integration iOS press --verify reports only the first of two repairs', async () => {
  const stamps = [undefined, undefined, STOPPED_APP_STAMP, BACKGROUND_APP_STAMP];
  await withRunnerStamps(stamps, async (call, commands) => {
    const data = await call('press', ['200', '400'], { verify: true });
    assert.deepEqual(commands, ['snapshot', 'snapshot', 'tap', 'snapshot']);
    assert.deepEqual(data.targetActivation, STOPPED_APP);
    assert.deepEqual(data.warnings, [iosTargetActivationDisclosure(STOPPED_APP)]);
  });
});

// The read after a gesture polls until the screen rests, so `snapshot` and `find` capture twice here.
test.each([
  {
    name: 'snapshot, whose first poll repaired the app',
    call: ['snapshot', []],
    stamps: [BACKGROUND_APP_STAMP, undefined],
    commands: ['snapshot', 'snapshot'],
    fact: BACKGROUND_APP,
  },
  {
    name: 'snapshot, whose polls both repaired the app',
    call: ['snapshot', []],
    stamps: [BACKGROUND_APP_STAMP, SUSPENDED_APP_STAMP],
    commands: ['snapshot', 'snapshot'],
    fact: BACKGROUND_APP,
  },
  {
    name: 'find focus, whose tap launched the app',
    call: ['find', ['Home', 'focus']],
    stamps: [undefined, undefined, STOPPED_APP_STAMP],
    commands: ['snapshot', 'snapshot', 'tap'],
    fact: STOPPED_APP,
  },
  {
    name: 'find click, whose capture and nested click both repaired the app',
    call: ['find', ['Home', 'click']],
    stamps: [BACKGROUND_APP_STAMP, undefined, STOPPED_APP_STAMP],
    commands: ['snapshot', 'snapshot', 'tap'],
    fact: BACKGROUND_APP,
  },
  {
    name: 'scroll --settle, whose settle polls repaired the app',
    // A short quiet time, so a slow capture does not change the number of polls.
    call: ['scroll', ['down'], { settle: true, settleQuietMs: 25 }],
    stamps: [undefined, BACKGROUND_APP_STAMP],
    commands: ['scroll', 'snapshot', 'snapshot', 'snapshot'],
    fact: BACKGROUND_APP,
  },
] as const)(
  'Provider-backed integration iOS reports one repair: $name',
  async ({ call: [command, positionals, flags], stamps, commands: expected, fact }) => {
    await withRunnerStamps(stamps, async (call, commands) => {
      await call('scroll', ['down']);
      const data = await call(command, [...positionals], flags);
      assert.deepEqual(commands, expected);
      assert.deepEqual(data.targetActivation, fact);
      const warnings = (data.warnings as string[]).filter((warning) => /session app/.test(warning));
      assert.deepEqual(warnings, [iosTargetActivationDisclosure(fact)]);
    });
  },
);

test('Provider-backed integration iOS open leaves a repair on its first snapshot', async () => {
  await withRunnerStamps([BACKGROUND_APP_STAMP], async (call, commands) => {
    const data = await call('open', ['com.example.demo'], { snapshot: true });
    assert.ok(commands.includes('snapshot'), commands.join());
    const snapshot = data.snapshot as Record<string, unknown>;
    assert.deepEqual(snapshot.targetActivation, BACKGROUND_APP);
    assert.equal(data.targetActivation, undefined);
    assert.equal(data.warnings, undefined);
  });
});

test('Provider-backed integration iOS batch leaves a repair on the step that made it', async () => {
  await withRunnerStamps([STOPPED_APP_STAMP, undefined], async (call) => {
    const press = { command: 'press', positionals: ['200', '400'] };
    const data = await call('batch', [], { batchSteps: [press, press] });
    const steps = data.results as { data: Record<string, unknown> }[];
    assert.deepEqual(
      steps.map((step) => step.data.targetActivation),
      [STOPPED_APP, undefined],
    );
    assert.equal(data.targetActivation, undefined);
    assert.equal(data.warnings, undefined);
  });
});
