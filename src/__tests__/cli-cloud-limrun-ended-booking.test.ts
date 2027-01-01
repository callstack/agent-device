import { afterEach, expect, test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { startDaemonRuntime } from '@agent-device/daemon';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import {
  bindCloudAttachment,
  bindHostedDaemon,
  replacePluginAttachment,
} from '../cli/connection/cloud-attachment.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import { runCliCapture } from './cli-capture.ts';
import { args, limrunEnv, limrunLease } from './cli-cloud-limrun.fixtures.ts';
import { postToDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import { locationOf, stubCloudApi } from './cli-cloud-session.fixtures.ts';

const { stores } = vi.hoisted(() => ({
  stores: [] as import('../../packages/daemon/src/core/session-store.ts').SessionStore[],
}));

vi.mock('../../packages/daemon/src/core/session-store.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../packages/daemon/src/core/session-store.ts')>();
  return {
    ...actual,
    SessionStore: class extends actual.SessionStore {
      constructor(...options: ConstructorParameters<typeof actual.SessionStore>) {
        super(...options);
        stores.push(this);
      }
    },
  };
});

vi.mock('@agent-device/plugins/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/plugins/store')>();
  const { hostedLimrunStoreCandidates } = await import('./cli-cloud-limrun.fixtures.ts');
  return { ...original, storePluginCandidates: hostedLimrunStoreCandidates };
});

vi.mock('@limrun/api/instance-client', () => ({
  createInstanceClient: async () => ({
    getConnectionState: () => 'connected',
    disconnect: () => {},
  }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  stores.length = 0;
});

const LEASE_TTL_MS = 10_000;
const BOOKING_ENDS_IN_MS = 5_000;
const IDLE_EXIT_MS = 60_000;

test('the daemon of an ended Limrun booking retires its open session and exits', async () => {
  const env = limrunEnv('current');
  const location = locationOf(env);
  stubCloudApi().mockResolvedValueOnce(Response.json(limrunLease('android'), { status: 201 }));
  const connected = await runCliCapture(args('android'), { env });
  expect(connected.code, connected.stdout).toBeNull();
  vi.unstubAllGlobals();
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
  const session = readRemoteConnectionState(location)!.cloudSession!;
  const expiresAt = new Date(Date.now() + BOOKING_ENDS_IN_MS).toISOString();
  const attachment = { ...limrunLease('android').attach, expiresAt };
  replacePluginAttachment(location, session.generation, attachment as never, 1);
  const attached = await bindCloudAttachment({
    location,
    session,
    host: createTestHostEnvironment({ env }),
    flags: { help: false, json: true, version: false },
  });
  const host = createTestHostEnvironment({
    env: {
      ...attached.host.env,
      AGENT_DEVICE_STATE_DIR: resolveDaemonPaths(attached.daemonStateDir).baseDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: String(IDLE_EXIT_MS),
    },
  });
  const runtime = await startDaemonRuntime({
    host,
    bindAttachment: async (directory) => bindHostedDaemon(host, directory),
    composeDeps: createDaemonRuntimeDeps,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  let exited = false;
  void runtime.closed.then(() => (exited = true));
  try {
    const allocate = connected.calls.find(({ command }) => command === 'lease_allocate')!;
    const response = await postToDaemon(runtime, {
      ...allocate,
      meta: { ...allocate.meta, leaseTtlMs: LEASE_TTL_MS },
    });
    if (!response.ok) throw new Error(response.error.message);
    const { lease, provider } = response.data as {
      lease: DeviceLease;
      provider: { device: DeviceInfo };
    };
    const store = stores.at(-1)!;
    store.publish('app', {
      name: 'app',
      device: provider.device,
      createdAt: Date.now(),
      actions: [],
      appBundleId: 'com.example.app',
      lease,
    });
    // Clearing Metro hints is the second native step that an ended booking cannot run.
    store.setRuntimeHints('app', { metroHost: '127.0.0.1', metroPort: 8081 });

    // The plugin shuts its runtime down at the end of the booking, before the lease expires.
    await vi.advanceTimersByTimeAsync(BOOKING_ENDS_IN_MS + 1_000);
    expect(store.get('app')).toBeDefined();
    await vi.advanceTimersByTimeAsync(LEASE_TTL_MS);
    // The teardown loads modules, which fake time does not wait for.
    await vi.waitFor(() => expect(store.get('app')).toBeUndefined());
    await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(exited).toBe(true);
    });
  } finally {
    const closing = runtime.close();
    await vi.advanceTimersByTimeAsync(30_000);
    await closing;
  }
});
