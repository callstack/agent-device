import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  buildAppleLogPredicate,
  buildIosDeviceConsoleLaunchArgs,
  buildIosSimulatorLogStreamArgs,
  buildSimulatorAppHistoryPredicate,
} from './log-predicate.ts';

test('Apple app-log predicate covers bundle provenance with no executable clause', () => {
  const predicate = buildAppleLogPredicate('com.example."quoted"');

  assert.match(predicate, /subsystem == "com\.example\.\\"quoted\\""/);
  assert.match(predicate, /subsystem CONTAINS "com\.example\.\\"quoted\\""/);
  assert.doesNotMatch(predicate, /process ==|CONTAINS\[c\]|eventMessage/);
});

test('simulator history is the install path alone, escaped, with no bundle id or name clause', () => {
  const predicate = buildSimulatorAppHistoryPredicate('/Bundle/"A"/Runner.app');

  assert.equal(predicate, String.raw`processImagePath BEGINSWITH "/Bundle/\"A\"/Runner.app/"`);
  assert.doesNotMatch(predicate, /subsystem|process ==|senderImagePath|ENDSWITH|OR/);
});

// Two installed apps can share an executable name; only the install path tells their processes
// apart, so the live stream scopes by that path exactly as history does.
test('the simulator log stream is scoped by install path, not by the shared executable name', () => {
  const args = buildIosSimulatorLogStreamArgs(
    {
      platform: 'apple',
      id: 'sim-1',
      name: 'iPhone 17',
      kind: 'simulator',
      target: 'mobile',
      simulatorSetPath: '/tmp/tenant-a/simulators',
    },
    buildSimulatorAppHistoryPredicate(
      '/Users/dev/Library/Developer/CoreSimulator/Devices/sim-1/data/containers/Data/Application/AAA111/Runner.app',
    ),
  );

  assert.deepEqual(args.slice(0, 8), [
    'simctl',
    '--set',
    '/tmp/tenant-a/simulators',
    'spawn',
    'sim-1',
    'log',
    'stream',
    '--style',
  ]);
  const predicate = args.at(-1) as string;
  assert.match(predicate, /^processImagePath BEGINSWITH "/);
  assert.match(predicate, /Runner\.app\/"$/);
  assert.doesNotMatch(predicate, /process ==|subsystem|CONTAINS/);
});

test('Apple app-log arguments preserve CoreDevice launch semantics', () => {
  assert.deepEqual(buildIosDeviceConsoleLaunchArgs('physical-1', 'com.example.app'), [
    'devicectl',
    'device',
    'process',
    'launch',
    '--device',
    'physical-1',
    '--console',
    '--terminate-existing',
    'com.example.app',
  ]);
});
