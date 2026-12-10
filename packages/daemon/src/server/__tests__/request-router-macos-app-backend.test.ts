import { expect, test } from 'vitest';
import path from 'node:path';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { makeMacOsSession } from '../../__tests__/support/session-factories.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { createRequestHandler } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { screenshotRuntimeFixture } from '../../__tests__/support/screenshot-runtime-fixture.ts';
import { screenshotCommandSurface } from '../../__tests__/support/screenshot-command-surface-fake.ts';

function macOsRouter(daemonBackend: string) {
  const sessionStore = makeSessionStore('agent-device-router-macos-app-backend-');
  sessionStore.publish(
    'default',
    makeMacOsSession('default', { appBundleId: 'com.apple.calculator' }),
  );
  const runtime = screenshotRuntimeFixture();
  const handler = createRequestHandler({
    host: createTestHostEnvironment({
      env: { ...process.env, AGENT_DEVICE_MACOS_APP_BACKEND: daemonBackend },
    }),
    createCommandSurface: screenshotCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    deviceRuntimeGateway: runtime.gateway,
    trackDownloadableArtifact: () => 'artifact-id',
  });
  const snapshot = async (macOsAppBackend: string | undefined) =>
    await handler({
      token: 'test-token',
      session: 'default',
      command: 'snapshot',
      positionals: [],
      flags: {},
      meta: { requestId: `req-snapshot-${macOsAppBackend ?? 'unset'}`, macOsAppBackend },
    });
  return { runtime, sessionStore, snapshot };
}

test('a snapshot from a shell naming another macOS app backend never reaches the Mac', async () => {
  const { runtime, sessionStore, snapshot } = macOsRouter('');

  const response = await snapshot('native');

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'INVALID_ARGS',
      hint: expect.stringContaining(
        `agent-device daemon stop --state-dir ${sessionStore.resolveDaemonStateDir()}`,
      ),
      details: {
        reason: 'macos-app-backend-mismatch',
        requestedBackend: 'native',
        daemonBackend: 'xctest',
        dispatched: 'no',
      },
    },
  });
  expect(runtime.binds).toEqual([]);
  expect(runtime.captureSnapshot).not.toHaveBeenCalled();
});

test('a snapshot from a shell naming the daemon backend, or none, runs', async () => {
  const { runtime, snapshot } = macOsRouter('native');

  expect(await snapshot('native')).toMatchObject({ ok: true });
  expect(await snapshot(undefined)).toMatchObject({ ok: true });
  expect(runtime.captureSnapshot).toHaveBeenCalledTimes(2);
});
