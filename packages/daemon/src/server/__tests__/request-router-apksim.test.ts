import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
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
