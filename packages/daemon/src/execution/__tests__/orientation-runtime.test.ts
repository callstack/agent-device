import { createTestHostEnvironment } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { expect, test, vi } from 'vitest';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';

// `orientation` carries `androidBlockingDialogGuard: true` (like every other generic-route leaf
// in this migration), so this file's Android device reaching the real request router below hits
// the real `adb`-backed `ensureNoAndroidBlockingDialogReady` check. Stub the owner-level dialog
// probe the same way `request-router-android-modal.test.ts` does, so that check short-circuits to
// "clear" without spawning `adb` — matching the daemon's own real guard seam instead of dodging
// the device platform this test is named for.
//
// The probe is owned by `window-state.ts`, which answers every window question from one dumpsys
// read; a stub aimed at the module it used to live in is a silent no-op, because the spread only
// adds a key nothing imports and the real spawn still runs.
vi.mock('@agent-device/platform-android/mechanics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/platform-android/mechanics')>();
  return {
    ...actual,
    getAndroidBlockingDialogObservation: vi.fn(async () => ({ status: 'clear' }) as const),
  };
});

import {
  orientationRuntimeOperationFacts,
  type SetOrientationResult,
} from '@agent-device/contracts/orientation-runtime';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  type DeviceBinding,
  type DeviceRuntimeGateway,
  type RuntimeFacts,
  type RuntimeOperationFact,
} from '@agent-device/contracts/platform-runtime';
import {
  orientationRuntimeUse,
  orientationUnlockRuntimeUse,
  type PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import { deviceShape } from '@agent-device/kernel/device';
import { makeSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { activateCompleteRefFrame, refFrameState } from '../../core/ref-frame.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import type { GenericPlatformExecutionParams } from '../../core/generic-leaf-execution.ts';
import {
  readRequestedOrientation,
  resolveBoundOrientationRuntime,
} from '../orientation-runtime.ts';
import { expectRefusesUnavailableExactOwnerFact } from '../../__tests__/support/runtime-binding-conformance.ts';
import { createRequestHandler } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { androidObservationFixture } from '../../__tests__/support/android-observation-fixture.ts';

// File-scoped id, not a shared literal: this owner binding's `local-family` kind reaches the
// real on-disk device-claim admission (`require-owner` policy), so a shared id risks a
// cross-file claim collision under parallel test-file execution.
const testDevice = {
  id: 'orientation-runtime-device',
  name: 'Pixel',
  platform: 'android',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
} as const;
const available = Object.freeze({ available: true } as const);
const unavailable = Object.freeze({
  available: false,
  reason: 'unsupported-platform-leaf' as const,
});

function orientationExecutionParams(
  positionals: string[],
  dispatchContext: GenericPlatformExecutionParams['dispatchContext'] = {},
): GenericPlatformExecutionParams {
  const session = makeSession('orientation-runtime', { device: testDevice });
  return {
    session,
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    command: 'orientation',
    request: { command: 'orientation', positionals, token: 't', session: session.name },
    positionals,
    out: undefined,
    dispatchContext,
  };
}

function runtimeHarness(
  fact: RuntimeOperationFact = available,
  setOrientation = vi.fn<() => Promise<SetOrientationResult | void>>(async () => undefined),
  unlockFact: RuntimeOperationFact = unavailable,
  unlockOrientation = vi.fn<() => Promise<void>>(async () => undefined),
) {
  const facts: RuntimeFacts<PlatformRuntimeOperations> = {
    device: { ...deviceShape(testDevice), providerMode: 'local' },
    operations: {
      setOrientation: fact,
      unlockOrientation: unlockFact,
    } as RuntimeFacts<PlatformRuntimeOperations>['operations'],
  };
  const binding = {
    device: testDevice,
    owner: localRuntimeOwner('android'),
    facts,
    operations: { setOrientation, unlockOrientation },
    [Symbol.asyncDispose]: async () => {},
  } satisfies DeviceBinding<PlatformRuntimeOperations>;
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => facts);
  const bindDevice = vi.fn(async (_device, use) =>
    narrowDeviceBinding(binding, use),
  ) as unknown as BindDeviceRuntime;
  const bind = vi.fn(async () => binding);
  const gateway: DeviceRuntimeGateway<PlatformRuntimeOperations> = {
    inspectFacts,
    bind,
    shutdown: async () => {},
  };
  return { setOrientation, unlockOrientation, inspectFacts, bindDevice, bind, gateway };
}

test('parses the requested rotation exactly as the retired leaf did, including its aliases', () => {
  expect(readRequestedOrientation(['landscape-left'])).toBe('landscape-left');
  expect(readRequestedOrientation(['left'])).toBe('landscape-left');
  expect(readRequestedOrientation(['auto'])).toBe('auto');
  expect(() => readRequestedOrientation(['sideways'])).toThrow();
});

test('auto admits the unlock use alone and reports the sensor mode without a rotation', async () => {
  const facts = orientationRuntimeOperationFacts({ orientation: unavailable, unlock: available });
  const harness = runtimeHarness(facts.setOrientation, undefined, facts.unlockOrientation);

  const resolved = await resolveBoundOrientationRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device: testDevice,
    positionals: ['auto'],
    inspectFacts: harness.inspectFacts,
    bindDevice: harness.bindDevice,
  });

  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  expect(harness.bindDevice).toHaveBeenCalledWith(testDevice, orientationUnlockRuntimeUse);
  expect(await resolved.execute(orientationExecutionParams(['auto']))).toEqual({
    action: 'orientation',
    orientation: 'auto',
    message: 'Rotation follows the device sensor',
  });
  expect(harness.unlockOrientation).toHaveBeenCalledTimes(1);
  expect(harness.setOrientation).not.toHaveBeenCalled();
});

test('auto is refused before binding on an owner that rotates but declares no unlock', async () => {
  const facts = orientationRuntimeOperationFacts({ orientation: available });
  const harness = runtimeHarness(facts.setOrientation, undefined, facts.unlockOrientation);

  const resolved = await resolveBoundOrientationRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device: testDevice,
    positionals: ['auto'],
    inspectFacts: harness.inspectFacts,
    bindDevice: harness.bindDevice,
  });

  expect(resolved.ok).toBe(false);
  if (resolved.ok) return;
  expect(resolved.response).toEqual({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'orientation auto is not supported on this device',
      details: { reason: 'unsupported-platform-leaf' },
      hint: 'orientation auto is only supported on ADB-backed Android.',
    },
  });
  expect(harness.bindDevice).not.toHaveBeenCalled();
});

test('resolves one admitted binding and reports the owner-observed rotation', async () => {
  const setOrientation = vi.fn(async () => ({ orientation: 'landscape-left' as const }));
  const harness = runtimeHarness(
    orientationRuntimeOperationFacts({ orientation: available }).setOrientation,
    setOrientation,
  );

  const resolved = await resolveBoundOrientationRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device: testDevice,
    positionals: ['landscape-left'],
    inspectFacts: harness.inspectFacts,
    bindDevice: harness.bindDevice,
  });

  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  expect(harness.bindDevice).toHaveBeenCalledWith(testDevice, orientationRuntimeUse);
  expect(await resolved.execute(orientationExecutionParams(['landscape-left']))).toEqual({
    action: 'orientation',
    orientation: 'landscape-left',
    message: 'Rotated to landscape-left',
  });
});

test('keeps the requested rotation but discloses that the owner reported nothing', async () => {
  const harness = runtimeHarness();

  const resolved = await resolveBoundOrientationRuntime({
    platformServices: daemonPlatformServicesFixture(),
    device: testDevice,
    positionals: ['portrait'],
    inspectFacts: harness.inspectFacts,
    bindDevice: harness.bindDevice,
  });
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) return;
  expect(await resolved.execute(orientationExecutionParams(['portrait']))).toEqual({
    action: 'orientation',
    orientation: 'portrait',
    confirmed: false,
    warning:
      'Requested portrait; the device owner reported no resulting orientation, so the rotation is unconfirmed.',
    message: 'Rotation requested: portrait (unconfirmed)',
  });
});

test('rejects an invalid rotation before inspection or binding', async () => {
  const harness = runtimeHarness();

  await expect(
    resolveBoundOrientationRuntime({
      platformServices: daemonPlatformServicesFixture(),
      device: testDevice,
      positionals: ['sideways'],
      inspectFacts: harness.inspectFacts,
      bindDevice: harness.bindDevice,
    }),
  ).rejects.toThrow();
  expect(harness.inspectFacts).not.toHaveBeenCalled();
  expect(harness.bindDevice).not.toHaveBeenCalled();
});

test('rejects an unavailable exact-owner fact before binding', async () => {
  await expectRefusesUnavailableExactOwnerFact({
    command: 'orientation',
    device: testDevice,
    unavailable,
  });
});

test('request router joins orientation admission to execution and ref invalidation', async () => {
  const setOrientation = vi.fn(async () => ({ orientation: 'landscape-left' as const }));
  const harness = runtimeHarness(
    orientationRuntimeOperationFacts({ orientation: available }).setOrientation,
    setOrientation,
    available,
  );
  const sessionStore = makeSessionStore('agent-device-orientation-generic-');
  const session = makeSession('orientation-runtime', { device: testDevice });
  activateCompleteRefFrame(session);
  sessionStore.publish(session.name, session);
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: '/tmp/daemon.log',
    token: 't',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    deviceRuntimeGateway: harness.gateway,
    androidObservation: androidObservationFixture,
    trackDownloadableArtifact: () => 'artifact',
  });

  const response = await handler({
    command: 'orientation',
    positionals: ['landscape-left'],
    token: 't',
    session: session.name,
    flags: {},
    meta: { requestId: 'orientation-router-join' },
  });

  expect(response).toMatchObject({
    ok: true,
    data: {
      action: 'orientation',
      orientation: 'landscape-left',
      message: 'Rotated to landscape-left',
    },
  });
  expect(refFrameState(session)).toBe('expired');
  expect(harness.bind).toHaveBeenCalledTimes(1);
  expect(setOrientation).toHaveBeenCalledTimes(1);

  const batch = await handler({
    command: 'batch',
    positionals: [],
    token: 't',
    session: session.name,
    flags: { batchSteps: [{ command: 'orientation', input: { orientation: ' Auto ' } }] },
  });
  expect(batch).toMatchObject({ ok: true, data: { executed: 1 } });
  expect(harness.unlockOrientation).toHaveBeenCalledTimes(1);
});
