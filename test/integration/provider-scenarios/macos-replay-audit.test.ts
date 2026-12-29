import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_MACOS } from './fixtures.ts';
import {
  type ProviderScenarioHarness,
  withProviderScenarioResource,
  withProviderScenarioTempDir,
} from './harness.ts';
import { createMacOsDesktopWorld } from './macos-world.ts';
import { createAppleRunnerProviderFromTranscript } from './providers.ts';
import { createProviderTranscript, type ProviderScenarioProviderEntry } from './transcript.ts';

const SETTINGS_BUNDLE_ID = 'com.apple.systempreferences';

const WINDOW_NODES = [
  {
    index: 0,
    type: 'Application',
    label: 'System Settings',
    rect: { x: 0, y: 0, width: 800, height: 600 },
  },
  {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'About',
    hittable: true,
    rect: { x: 20, y: 100, width: 180, height: 48 },
  },
  {
    index: 2,
    parentIndex: 0,
    type: 'Button',
    hittable: true,
    rect: { x: 300, y: 100, width: 20, height: 20 },
  },
];

const WINDOW_SNAPSHOT: ProviderScenarioProviderEntry = {
  command: 'macos.runner.snapshot',
  deviceId: PROVIDER_SCENARIO_MACOS.id,
  platform: 'apple',
  repeat: true,
  result: { nodes: WINDOW_NODES, truncated: false },
};

function tapEntry(x: number, y: number): ProviderScenarioProviderEntry {
  return {
    command: 'macos.runner.tap',
    deviceId: PROVIDER_SCENARIO_MACOS.id,
    platform: 'apple',
    request: { command: 'tap', x, y, appBundleId: SETTINGS_BUNDLE_ID },
    result: { x, y },
  };
}

async function withSettingsSession(
  entries: ProviderScenarioProviderEntry[],
  run: (daemon: ProviderScenarioHarness) => Promise<void>,
): Promise<void> {
  // The transcript refuses any unscripted runner command, the native iOS audit included.
  const runnerTranscript = createProviderTranscript([WINDOW_SNAPSHOT, ...entries]);
  await withProviderScenarioResource(
    async () =>
      await createMacOsDesktopWorld({
        appleRunnerProvider: createAppleRunnerProviderFromTranscript(
          runnerTranscript,
          'macos.runner',
        ),
      }),
    async ({ daemon }) => {
      assertRpcOk(await daemon.callCommand('open', ['settings'], { platform: 'macos' }));
      await run(daemon);
      runnerTranscript.assertComplete();
    },
  );
}

test('Provider-backed integration macOS replay runs script steps against the open app session', async () => {
  await withProviderScenarioTempDir('agent-device-macos-replay-', async (dir) => {
    const scriptPath = path.join(dir, 'settings.ad');
    fs.writeFileSync(
      scriptPath,
      [
        'context platform=macos',
        'is exists "role=button label=About"',
        'click "role=button label=About"',
        '',
      ].join('\n'),
    );
    await withSettingsSession([tapEntry(110, 124)], async (daemon) => {
      // The open session is what scopes a replay to the scripted providers. Without a session or a
      // device selector the steps run on the real Mac, so this script carries no `open`.
      const replay = assertRpcOk(
        await daemon.callCommand('replay', [scriptPath], { platform: 'macos' }),
      );
      assert.equal(replay.replayed, 2);
    });
  });
});

test('Provider-backed integration macOS audit reports an unnamed control and leaves size unchecked', async () => {
  await withSettingsSession([tapEntry(310, 110)], async (daemon) => {
    const audit = assertRpcOk(await daemon.callCommand('audit'));
    const findings = audit.findings as Array<{ kind: string; ref: string }>;
    // The unnamed control is 20x20, so a checked size would add a `small-target` finding.
    assert.deepEqual(
      findings.map(({ kind, ref }) => [kind, ref]),
      [['missing-name', '@e3']],
    );
    assert.match(String(audit.limitations), /Target size was not checked/);
    // The pinned finding ref presses the control the finding names.
    assertRpcOk(await daemon.callCommand('press', [`@e3-s${audit.refsGeneration}`]));
  });
});
