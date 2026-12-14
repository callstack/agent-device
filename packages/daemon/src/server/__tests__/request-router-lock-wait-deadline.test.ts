import { test, expect, vi } from 'vitest';
import path from 'node:path';
import { createTestDeviceInventoryGatewaysFromProvider } from '@agent-device/device-selection/inventory-gateways-fixtures';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import type { DeviceRuntimeGateway } from '@agent-device/contracts/platform-runtime';
import {
  type PlatformRuntimeOperations,
  snapshotRuntimePlanUses,
} from '@agent-device/contracts/platform-runtime-operations';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { legacyDispatchCapture } from '../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import { forwardingCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { createRequestHandler } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { snapshotRuntimeFixture } from '../../__tests__/support/snapshot-runtime-fixture.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';

vi.mock('../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));

function snapshotDeviceRuntimeGateway(): DeviceRuntimeGateway<PlatformRuntimeOperations> {
  const runtime = snapshotRuntimeFixture();
  return {
    inspectFacts: runtime.inspectFacts,
    bind: async ({ device }) => {
      const [facts, binding] = await Promise.all([
        runtime.inspectFacts(device),
        runtime.bindDevice(device, snapshotRuntimePlanUses[2]),
      ]);
      return { ...binding, facts, [Symbol.asyncDispose]: async () => {} };
    },
    shutdown: async () => {},
  };
}

test('a request queued behind its session lock is refused at its deadline, not dispatched late', async () => {
  const { promise: holderReleased, resolve: releaseHolder } = Promise.withResolvers<void>();
  legacyDispatchCapture.mockReset();
  legacyDispatchCapture.mockImplementationOnce(async () => {
    await holderReleased;
    return { nodes: [] };
  });
  legacyDispatchCapture.mockResolvedValue({ nodes: [] });
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: forwardingCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore: makeSessionStore('agent-device-router-lock-wait-'),
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGatewaysFromProvider(async () => [
      {
        platform: 'android',
        target: 'mobile',
        id: 'emulator-5554',
        name: 'Pixel 9',
        kind: 'emulator',
        booted: true,
      },
    ]),
    deviceRuntimeGateway: snapshotDeviceRuntimeGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const request = {
    token: 'test-token',
    session: 'qa',
    command: 'snapshot',
    positionals: [],
    flags: { serial: 'emulator-5554' },
  };

  const holder = handler({ ...request, meta: { requestId: 'lock-wait-holder' } });
  await vi.waitFor(() => expect(legacyDispatchCapture).toHaveBeenCalledOnce());

  const registration = registerRequestAbort('lock-wait-queued', undefined, {
    resultDeadlineMs: Date.now() + 50,
  });
  try {
    const queued = await handler({ ...request, meta: { requestId: 'lock-wait-queued' } });
    expect(queued).toMatchObject({
      ok: false,
      error: {
        code: 'DEVICE_IN_USE',
        retriable: true,
        details: { reason: 'request_lock_timeout', keyKind: 'session', dispatched: 'no' },
      },
    });
  } finally {
    clearRequestAbortRegistration(registration);
  }
  expect(legacyDispatchCapture).toHaveBeenCalledOnce();

  releaseHolder();
  expect((await holder).ok).toBe(true);
  expect(legacyDispatchCapture).toHaveBeenCalledOnce();
});
