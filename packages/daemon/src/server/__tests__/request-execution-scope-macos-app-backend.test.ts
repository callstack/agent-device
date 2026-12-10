import { createTestHostEnvironment } from '@agent-device/test-kit';
import { expect, test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  daemonPlatformServicesFixture,
  daemonClaimRecoveryGatewayFixture,
} from '../../__tests__/support/platform-services-fixture.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { createRequestExecutionScope } from '../request-execution-scope.ts';
import {
  platformRequestScopeFixture,
  unavailableDeviceRuntimeGateway,
} from '../../__tests__/support/unavailable-device-runtime-gateway.ts';

const MAC: DeviceInfo = {
  platform: 'apple',
  appleOs: 'macos',
  id: 'host-mac',
  name: 'Host Mac',
  kind: 'device',
  target: 'desktop',
  booted: true,
};
const ANDROID: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

async function inspect(params: {
  daemonBackend: string | undefined;
  requestedBackend: unknown;
  device: DeviceInfo;
}): Promise<{ reachedGateway: boolean; error?: unknown }> {
  let reachedGateway = false;
  const sessionStore = makeSessionStore('agent-device-macos-app-backend-');
  await using scope = await createRequestExecutionScope({
    host: createTestHostEnvironment({
      env: { ...process.env, AGENT_DEVICE_MACOS_APP_BACKEND: params.daemonBackend },
    }),
    platformServices: daemonPlatformServicesFixture(),
    claimRecoveryGateway: daemonClaimRecoveryGatewayFixture(),
    trackClaimRecoveryDisposal: () => {},
    deviceRuntimeGateway: {
      ...unavailableDeviceRuntimeGateway,
      inspectFacts: async (device) => {
        reachedGateway = true;
        return await unavailableDeviceRuntimeGateway.inspectFacts(device);
      },
    },
    platformRequestScope: platformRequestScopeFixture(),
    req: {
      token: 't',
      session: 'default',
      // `open` installs no device admission of its own; the backend check must add it.
      command: 'open',
      positionals: [],
      flags: {},
      meta: { macOsAppBackend: params.requestedBackend as string | undefined },
    },
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
  });
  try {
    await scope.inspectFacts(params.device);
    return { reachedGateway };
  } catch (error) {
    return { reachedGateway, error };
  }
}

test.for([
  ['native', undefined],
  ['native', 'xctest'],
  ['xctest', 'native'],
  [' Native ', ''],
] as const)(
  'a caller naming the %s backend is refused before a daemon on %s reaches the Mac',
  async ([requestedBackend, daemonBackend]) => {
    const outcome = await inspect({ daemonBackend, requestedBackend, device: MAC });

    expect(outcome.reachedGateway).toBe(false);
    expect(outcome.error).toMatchObject({
      code: 'INVALID_ARGS',
      details: {
        reason: 'macos-app-backend-mismatch',
        requestedBackend: requestedBackend.trim().toLowerCase(),
        daemonBackend: daemonBackend?.trim() ? daemonBackend : 'xctest',
        hint: expect.stringMatching(/^Stop it with agent-device daemon stop --state-dir \S/),
      },
    });
  },
);

test.for([
  ['native', 'native'],
  ['xctest', undefined],
  ['XCTEST', 'xctest'],
] as const)(
  'a caller naming the %s backend reaches a Mac whose daemon runs %s',
  async ([requestedBackend, daemonBackend]) => {
    const outcome = await inspect({ daemonBackend, requestedBackend, device: MAC });

    expect(outcome).toEqual({ reachedGateway: true });
  },
);

// An SDK or raw JSON-RPC caller can send any JSON value; only a non-blank string names a backend.
test.for([undefined, '', '  ', null, 5, true])(
  'a caller sending macOsAppBackend %j names no backend and uses the daemon one',
  async (requestedBackend) => {
    const outcome = await inspect({ daemonBackend: 'native', requestedBackend, device: MAC });

    expect(outcome).toEqual({ reachedGateway: true });
  },
);

test('a differing or invalid backend never fails another platform', async () => {
  for (const requestedBackend of ['native', 'sideways']) {
    const outcome = await inspect({ daemonBackend: 'xctest', requestedBackend, device: ANDROID });

    expect(outcome).toEqual({ reachedGateway: true });
  }
});

test('an invalid backend on a Mac is refused as the daemon refuses its own', async () => {
  const outcome = await inspect({
    daemonBackend: 'xctest',
    requestedBackend: 'sideways',
    device: MAC,
  });

  expect(outcome.reachedGateway).toBe(false);
  expect(outcome.error).toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Invalid AGENT_DEVICE_MACOS_APP_BACKEND: sideways. Use xctest|native.',
  });
});
