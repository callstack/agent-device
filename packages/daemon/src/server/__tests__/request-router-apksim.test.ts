import fs from 'node:fs';
import {
  apksimAdbEndpointError,
  type DeviceInventoryRequest,
} from '@agent-device/contracts/device';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { withLocalSocket } from '../../core/daemon-policy.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { getResolveTargetDeviceMock } from '../../__tests__/support/request-router-dispatch-mocks.ts';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { makeSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import { trackUploadedArtifact } from '../../resources/artifact-tracking.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';

const device = {
  platform: 'android',
  kind: 'simulator',
  id: 'apksim:lab',
  name: 'lab',
  booted: true,
} as const;
const selector = { platform: device.platform, serial: device.id };
const session = 'remote-apksim';

function uploadApk() {
  const tempDir = mkdtempForTestSync('remote-apksim-upload-');
  const artifactPath = path.join(tempDir, 'app.apk');
  fs.writeFileSync(artifactPath, 'apk');
  return trackUploadedArtifact({ artifactPath, tempDir });
}

test.each([
  { command: 'devices', positionals: [] },
  { command: 'lease_allocate', positionals: [] },
  { command: 'open', positionals: ['./app.apk'] },
  { command: 'install', positionals: ['app.apk'] },
  { command: 'boot', positionals: [] },
  { command: 'batch', positionals: [] },
  { command: 'snapshot', positionals: [] },
  { command: 'close', positionals: [] },
])('public-network $command cannot bind a host app simulator', async ({ command, positionals }) => {
  const existing = command === 'snapshot' || command === 'close';
  const store = makeSessionStore('remote-apksim-');
  if (existing) store.publish(session, makeSession(session, { device }));
  const resolve = getResolveTargetDeviceMock().mockReset().mockResolvedValue(device);
  const bind = vi.fn<typeof lifecycleDeviceRuntimeGateway.bind>((request) =>
    lifecycleDeviceRuntimeGateway.bind(request),
  );
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore: store,
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: { ...lifecycleDeviceRuntimeGateway, bind },
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const result = await handler({
    token: 'test-token',
    session,
    command,
    positionals,
    flags:
      command === 'batch'
        ? { batchSteps: [{ command: 'open', positionals: ['dev.example'], flags: selector }] }
        : existing
          ? {}
          : selector,
    meta: {
      requestId: 'remote-' + command,
      sessionExplicit: true,
      ...(command === 'install' ? { uploadedArtifactId: uploadApk() } : {}),
    },
    internal: { publicNetworkOnly: true },
  });
  expect(result).toMatchObject({
    ok: false,
    error: { details: { reason: 'REMOTE_HOST_INPUT_DENIED', field: 'serial' } },
  });
  expect(bind).not.toHaveBeenCalled();
  if (!result.ok) expect(result.error.logPath).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
  expect(store.toArray()).toHaveLength(existing ? 1 : 0);
});

test.each(['devices', 'snapshot', 'open', 'batch', 'replay'] as const)(
  'public-network %s hides APKSim ADB endpoint diagnostics paths',
  async (command) => {
    const serial = '127.0.0.1:5585';
    const refused = apksimAdbEndpointError();
    refused.cause = new Error('/private/host/path');
    const resolve = getResolveTargetDeviceMock().mockReset().mockRejectedValue(refused);
    const local = vi.fn(async () => {
      throw refused;
    });
    const bind = vi.fn(lifecycleDeviceRuntimeGateway.bind);
    const handler = createRequestHandler({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      token: 'test-token',
      sessionStore: makeSessionStore('remote-apksim-'),
      leaseRegistry: new LeaseRegistry(),
      deviceRuntimeGateway: { ...lifecycleDeviceRuntimeGateway, bind },
      deviceInventoryGateways: createTestDeviceInventoryGateways({ local }),
      trackDownloadableArtifact: () => 'artifact-id',
    });
    const positionals = command === 'open' ? ['dev.example'] : [];
    if (command === 'replay') {
      const script = path.join(mkdtempForTestSync('apksim-script-'), 'open.ad');
      fs.writeFileSync(script, 'open "dev.example"\n');
      positionals.push(script);
    }
    const response = await handler({
      token: 'test-token',
      session,
      command,
      positionals,
      flags:
        command === 'batch'
          ? {
              batchSteps: [
                {
                  command: 'open',
                  positionals: ['dev.example'],
                  flags: { platform: 'android', serial },
                },
              ],
            }
          : { platform: 'android', serial },
      meta: { requestId: 'remote-adb-' + command, sessionExplicit: true },
      internal: { publicNetworkOnly: true },
    });
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: 'INVALID_ARGS',
        details: { reason: 'REMOTE_HOST_INPUT_DENIED', field: 'serial' },
        diagnosticsRecord: expect.any(Object),
      },
    });
    if (!response.ok) {
      expect(response.error.logPath).toBeUndefined();
      expect(response.error.cause).toBeUndefined();
    }
    if (command === 'replay') {
      expect(response).toMatchObject({ error: { details: { dispatched: 'no' } } });
      expect(JSON.stringify(response)).not.toContain(positionals[0]);
    }
    expect(command === 'devices' ? local : resolve).toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  },
);

test.each<{ caller: string; socket: boolean; request: Partial<DaemonRequest>; listed: boolean }>([
  { caller: 'a local socket', socket: true, request: {}, listed: true },
  { caller: 'another transport', socket: false, request: {}, listed: false },
  {
    caller: 'a public network',
    socket: true,
    request: { internal: { publicNetworkOnly: true } },
    listed: false,
  },
  { caller: 'a lease', socket: true, request: { meta: { tenantId: 'tenant-a' } }, listed: false },
])('devices from $caller asks for app simulators: $listed', async (scenario) => {
  const requests: DeviceInventoryRequest[] = [];
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore: makeSessionStore('apksim-devices-'),
    leaseRegistry: new LeaseRegistry(),
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways({
      local: async (request) => {
        requests.push(request);
        return [device];
      },
    }),
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const list = async () =>
    await handler({
      token: 'test-token',
      session,
      command: 'devices',
      positionals: [],
      flags: { platform: 'android' },
      ...scenario.request,
    });
  const response = await (scenario.socket ? withLocalSocket(list) : list());
  expect(response).toMatchObject({
    ok: true,
    data: { devices: scenario.listed ? [{ id: device.id, booted: true }] : [] },
  });
  expect(requests.map((request) => request.includeAppSimulators)).toEqual([
    scenario.listed ? true : undefined,
  ]);
});
