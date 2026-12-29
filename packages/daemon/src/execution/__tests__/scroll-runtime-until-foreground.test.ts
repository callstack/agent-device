import assert from 'node:assert/strict';
import { expect, test } from 'vitest';
import type { BoundDeviceRuntime, RuntimeFacts } from '@agent-device/contracts/platform-runtime';
import type { SnapshotResult } from '@agent-device/contracts/interactor-types';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { AppError } from '@agent-device/kernel/errors';
import { unavailableDeploymentSnapshotAndShutdownOperationFacts } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { makeAndroidSession } from '../../__tests__/support/session-factories.ts';
import type { DaemonCommandContext } from '../../core/context.ts';
import type { GenericPlatformExecutionParams } from '../../core/generic-leaf-execution.ts';
import type { BindDeviceRuntime } from '../../core/request-runtime-binding.ts';
import { resolveBoundScrollRuntime } from '../scroll-runtime.ts';
import { untilNodes } from './scroll-runtime.fixtures.ts';

/** Scrolls an Android list whose target is on screen from the second capture on. */
async function runAndroidUntil(
  appBundleId: string | undefined,
  foregrounds: (string | undefined)[],
  unreadable?: Pick<SnapshotResult, 'nodes' | 'quality'>,
) {
  const counts = { captures: 0, scrolls: 0 };
  const available = { available: true } as const;
  const facts = {
    device: { family: 'android', kind: 'emulator', providerMode: 'local' },
    operations: {
      ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
      scrollDirection: available,
      captureSnapshot: available,
    },
  } as unknown as RuntimeFacts<PlatformRuntimeOperations>;
  const operations = {
    scrollDirection: async () => {
      counts.scrolls += 1;
      return { report: {} };
    },
    captureSnapshot: async () => {
      const foregroundWindowPackage = foregrounds[counts.captures];
      counts.captures += 1;
      return {
        backend: 'android',
        nodes: untilNodes(counts.captures === 1 ? 2400 : 300, true),
        ...unreadable,
        androidSnapshot: {
          backend: 'android-helper',
          ...(foregroundWindowPackage === undefined ? {} : { foregroundWindowPackage }),
        },
      };
    },
  };
  const session = makeAndroidSession('scroll-foreground', { appBundleId });
  const context = { until: 'label=Email', appBundleId } as DaemonCommandContext;
  const resolved = await resolveBoundScrollRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device: session.device,
    positionals: ['down'],
    context,
    session,
    flags: undefined,
    inspectFacts: async () => facts,
    bindDevice: (async () =>
      ({
        facts,
        operations,
      }) as unknown as BoundDeviceRuntime<never>) as unknown as BindDeviceRuntime,
  });
  assert.ok(resolved.ok);
  const outcome = await resolved
    .execute({
      session,
      sessionName: session.name,
      command: 'scroll',
      positionals: ['down'],
      dispatchContext: context,
    } as unknown as GenericPlatformExecutionParams)
    .catch((error: unknown) => error);
  return { ...counts, outcome };
}

test.each([
  { when: 'before the first swipe', shown: ['com.launcher'], passes: 0, dispatched: 'no' },
  { when: 'after a swipe', shown: ['com.example.app', 'com.launcher'], passes: 1 },
  { when: 'after an unnamed capture', shown: [undefined, 'com.launcher'], passes: 1 },
])(
  'bound scroll --until refuses the Android launcher $when',
  async ({ shown, passes, dispatched }) => {
    const { outcome, captures, scrolls } = await runAndroidUntil('com.example.app', shown);

    assert.ok(outcome instanceof AppError);
    expect(outcome.details).toMatchObject({
      reason: 'scroll_until_app_not_foreground',
      expectedPackage: 'com.example.app',
      foregroundPackage: 'com.launcher',
      passes,
    });
    assert.equal(outcome.details?.dispatched, dispatched);
    assert.equal(scrolls, passes);
    assert.equal(captures, passes + 1);
  },
);

test('bound scroll --until refuses when the Android app in front changes between passes', async () => {
  const { outcome, scrolls } = await runAndroidUntil('com.example.app', [
    'com.android.chrome',
    'com.example.app',
  ]);

  assert.ok(outcome instanceof AppError);
  expect(outcome.details).toMatchObject({
    reason: 'scroll_until_app_not_foreground',
    expectedPackage: 'com.android.chrome',
    foregroundPackage: 'com.example.app',
    passes: 1,
  });
  assert.equal(scrolls, 1);
});

test.each([
  ['the session app is in front', 'com.example.app', 'com.example.app'],
  ['it starts and stays in a browser tab', 'com.example.app', 'com.android.chrome'],
  ['it starts and stays in Settings', 'com.example.app', 'com.android.settings'],
  ['the launcher is the session app', 'com.launcher', 'com.launcher'],
  ['the session has no app', undefined, 'com.launcher'],
  ['the capture names no foreground app', 'com.example.app', undefined],
])('bound scroll --until keeps scrolling Android when %s', async (_when, app, foreground) => {
  const { outcome, scrolls } = await runAndroidUntil(app, [foreground, foreground]);

  expect(outcome).toMatchObject({ until: 'label=Email', passes: 1 });
  assert.equal(scrolls, 1);
});

const UNREADABLE: {
  shape: string;
  capture: Pick<SnapshotResult, 'nodes' | 'quality'>;
  refusal: string;
}[] = [
  { shape: 'empty', capture: { nodes: [] }, refusal: 'no-capture' },
  {
    shape: 'sparse',
    capture: {
      nodes: [],
      quality: { state: 'sparse', backend: 'android-helper', reason: 'presentation failed' },
    },
    refusal: 'sparse-tree',
  },
];

test.each(UNREADABLE)(
  'bound scroll --until names the launcher when the capture is $shape',
  async ({ capture }) => {
    const { outcome, captures, scrolls } = await runAndroidUntil(
      'com.example.app',
      ['com.launcher'],
      capture,
    );

    assert.ok(outcome instanceof AppError);
    expect(outcome.details).toMatchObject({
      reason: 'scroll_until_app_not_foreground',
      foregroundPackage: 'com.launcher',
      passes: 0,
      dispatched: 'no',
    });
    assert.deepEqual([captures, scrolls], [1, 0]);
  },
);

test.each(
  UNREADABLE.flatMap((row) => [
    { ...row, proof: 'the session app in front', foreground: 'com.example.app' },
    { ...row, proof: 'no foreground app named', foreground: undefined },
  ]),
)(
  'bound scroll --until still refuses a capture that is $shape with $proof',
  async ({ capture, refusal, foreground }) => {
    const { outcome, captures, scrolls } = await runAndroidUntil(
      'com.example.app',
      [foreground],
      capture,
    );

    assert.ok(outcome instanceof AppError);
    expect(outcome.details).toMatchObject({
      reason: 'scroll_until_capture_unreadable',
      captureRefusal: refusal,
    });
    assert.deepEqual([captures, scrolls], [1, 0]);
  },
);
