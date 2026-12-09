import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  buildAppleLogPredicate,
  buildIosDeviceConsoleLaunchArgs,
  buildIosSimulatorLogStreamArgs,
  buildSimulatorAppHistoryPredicate,
} from './log-predicate.ts';

test('Apple app-log predicate covers bundle and executable provenance', () => {
  const predicate = buildAppleLogPredicate('com.example."quoted"', 'ExampleExec');

  assert.match(predicate, /subsystem == "com\.example\.\\"quoted\\""/);
  assert.match(predicate, /subsystem CONTAINS "com\.example\.\\"quoted\\""/);
  assert.match(predicate, /process == "ExampleExec"/);
  assert.match(predicate, /processImagePath CONTAINS\[c\] "\/ExampleExec\.app\/"/);
  assert.doesNotMatch(predicate, /eventMessage/);
});

test('simulator history names the app by install path and never by executable name', () => {
  const predicate = buildSimulatorAppHistoryPredicate('com.example.app', '/Bundle/"A"/Runner.app');

  assert.match(predicate, /subsystem == "com\.example\.app"/);
  assert.match(predicate, /processImagePath BEGINSWITH "\/Bundle\/\\"A\\"\/Runner\.app\/"/);
  assert.doesNotMatch(predicate, /process ==|senderImagePath BEGINSWITH|ENDSWITH\[c\] "\/Runner/);
  assert.equal(
    buildSimulatorAppHistoryPredicate('com.example.app'),
    buildSimulatorAppHistoryPredicate('com.example.app', undefined),
  );
  assert.doesNotMatch(buildSimulatorAppHistoryPredicate('com.example.app'), /BEGINSWITH/);
});

test('Apple app-log arguments preserve simulator-set and CoreDevice launch semantics', () => {
  assert.deepEqual(
    buildIosSimulatorLogStreamArgs(
      {
        platform: 'apple',
        id: 'sim-1',
        name: 'iPhone 17',
        kind: 'simulator',
        target: 'mobile',
        simulatorSetPath: '/tmp/tenant-a/simulators',
      },
      { appBundleId: 'com.example.app', executableName: 'ExampleExec' },
    ),
    [
      'simctl',
      '--set',
      '/tmp/tenant-a/simulators',
      'spawn',
      'sim-1',
      'log',
      'stream',
      '--style',
      'compact',
      '--level',
      'info',
      '--predicate',
      buildAppleLogPredicate('com.example.app', 'ExampleExec'),
    ],
  );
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
