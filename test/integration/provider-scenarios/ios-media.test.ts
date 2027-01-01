import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { test } from 'vitest';
import { PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness } from './harness.ts';
import { createRecordingAppleToolProvider, simctlListDevicesResult } from './providers.ts';

test('Provider-backed integration iOS media add sends the photo through simctl', async () => {
  const photo = path.join(mkdtempForTestSync('agent-device-ios-media-scenario-'), 'receipt.jpg');
  fs.writeFileSync(photo, Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex'));
  const tool = createRecordingAppleToolProvider({
    simctl: async (args) =>
      simctlListDevicesResult(args, 'iOS 18.5', [
        {
          name: PROVIDER_SCENARIO_IOS_SIMULATOR.name,
          udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
          state: 'Booted',
        },
      ]) ?? { stdout: '', stderr: '', exitCode: 0 },
  });
  const daemon = await createProviderScenarioHarness({
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
    appleToolProvider: () => tool.provider,
  });
  try {
    const result = await daemon.client().command.media({
      action: 'add',
      path: photo,
      platform: 'ios',
      udid: PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    });

    assert.deepEqual(result, {
      action: 'add',
      platform: 'ios',
      fileName: 'receipt.png',
      message: 'Added photo to the gallery: receipt.png',
    });
    const sent = tool.calls.filter((call) => call.includes('addmedia'));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.slice(0, 3), [
      'simctl',
      'addmedia',
      PROVIDER_SCENARIO_IOS_SIMULATOR.id,
    ]);
    assert.equal(path.basename(sent[0]![3]!), 'receipt.png');
    assert.equal(fs.existsSync(sent[0]![3]!), false);
  } finally {
    await daemon.close();
  }
});
