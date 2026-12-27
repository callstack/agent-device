import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { BoundDeviceRuntime, RuntimeFacts } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  ANDROID_EMULATOR,
  IOS_SIMULATOR,
  IPADOS_SIMULATOR,
  TVOS_SIMULATOR,
  VISIONOS_SIMULATOR,
  unavailableDeploymentSnapshotAndShutdownOperationFacts,
} from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import type { DaemonCommandContext } from '../../core/context.ts';
import type { GenericPlatformExecutionParams } from '../../core/generic-leaf-execution.ts';
import type { BindDeviceRuntime } from '../../core/request-runtime-binding.ts';
import { resolveBoundScrollRuntime } from '../scroll-runtime.ts';

const HARMONYOS_DEVICE: DeviceInfo = {
  platform: 'harmonyos',
  id: 'harmony-1',
  name: 'HarmonyOS phone',
  kind: 'device',
};
const LIST = { x: 0, y: 0, width: 400, height: 800 };
const BAR = { x: 0, y: 700, width: 400, height: 60 };

/** Searches for a row that never appears in a list that moves once and then ends. */
async function searchPastTheEnd(device: DeviceInfo, bar: boolean) {
  const swipes: Record<string, unknown>[] = [];
  const available = { available: true } as const;
  const facts = {
    device: { family: 'apple', kind: 'simulator', providerMode: 'local' },
    operations: {
      ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
      scrollDirection: available,
      captureSnapshot: available,
    },
  } as unknown as RuntimeFacts<PlatformRuntimeOperations>;
  const row = () => `Row ${Math.min(swipes.length, 1)}`;
  const operations = {
    scrollDirection: async (input: { options: Record<string, unknown> }) => {
      swipes.push(input.options);
      return { report: {} };
    },
    captureSnapshot: async () => ({
      backend: 'xctest',
      nodes: [
        { index: 0, type: 'ScrollView', label: 'Feed', rect: LIST },
        { index: 1, parentIndex: 0, type: 'Button', label: row(), rect: { ...BAR, y: 200 } },
        ...(bar ? [{ index: 2, type: 'Button', label: 'Bar', rect: BAR }] : []),
      ],
    }),
  };
  const session = { ...makeIosSession('scroll-overlay'), device };
  const context = { until: 'label=Missing' } as DaemonCommandContext;
  const resolved = await resolveBoundScrollRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device,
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
    .then(
      () => assert.fail('the search must end without a match'),
      (error: unknown) => error,
    );
  assert.ok(outcome instanceof AppError);
  const { reason, passes } = outcome.details ?? {};
  return { swipes, verdict: { reason, passes } };
}

test.each([
  { os: 'HarmonyOS', device: HARMONYOS_DEVICE, offersList: false },
  { os: 'Android', device: ANDROID_EMULATOR, offersList: true },
  { os: 'iOS', device: IOS_SIMULATOR, offersList: true },
  { os: 'iPadOS', device: IPADOS_SIMULATOR, offersList: true },
  { os: 'tvOS', device: TVOS_SIMULATOR, offersList: true },
  { os: 'visionOS', device: VISIONOS_SIMULATOR, offersList: true },
])('$os scroll --until ends on the same edge verdict with or without an overlay', async (row) => {
  const open = await searchPastTheEnd(row.device, false);
  const covered = await searchPastTheEnd(row.device, true);

  assert.deepEqual(open.verdict, { reason: 'scroll_until_edge_reached', passes: 3 });
  assert.deepEqual(covered.verdict, open.verdict);
  assert.equal(
    open.swipes.every((options) => 'listPassRect' in options),
    row.offersList,
  );
  assert.ok(covered.swipes.every((options) => !('listPassRect' in options)));
});

test('HarmonyOS scroll --until hands its owner only the resolved request options', async () => {
  const { swipes } = await searchPastTheEnd(HARMONYOS_DEVICE, true);
  for (const options of swipes) {
    assert.deepEqual(Object.keys(options).sort(), [
      'amount',
      'durationMs',
      'pixels',
      'releaseBehavior',
    ]);
  }
});
