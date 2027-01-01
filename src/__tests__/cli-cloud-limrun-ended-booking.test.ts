import { afterEach, expect, test, vi } from 'vitest';
import type { DaemonRuntimeDeps } from '@agent-device/daemon';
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
});

/** Lets `open` succeed without adb. Everything else, the facts first, stays the real plugin's. */
function openWithoutDevice(deps: DaemonRuntimeDeps): DaemonRuntimeDeps {
  const gateway = deps.deviceRuntimeGateway;
  const bind: typeof gateway.bind = async (request) => {
    const binding = await gateway.bind(request);
    return {
      ...binding,
      operations: {
        ...binding.operations,
        resolveOpenTarget: async () => ({ appBundleId: 'com.example.app' }),
        prepareApplicationOpen: async () => {},
        openApplication: async () => ({ timing: {} }),
        applyRuntimeHints: async () => {},
      },
    };
  };
  return { ...deps, deviceRuntimeGateway: { ...gateway, bind } };
}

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
    composeDeps: async (input) => openWithoutDevice(await createDaemonRuntimeDeps(input)),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  let exited = false;
  void runtime.closed.then(() => (exited = true));
  try {
    const allocate = connected.calls.find(({ command }) => command === 'lease_allocate')!;
    const meta = { ...allocate.meta, leaseTtlMs: LEASE_TTL_MS };
    expect(await postToDaemon(runtime, { ...allocate, meta })).toMatchObject({ ok: true });
    const opened = await postToDaemon(runtime, {
      ...allocate,
      command: 'open',
      positionals: ['com.example.app'],
      flags: { noSnapshot: true },
      // Clearing Metro hints is the second native step that an ended booking cannot run.
      runtime: { platform: 'android', metroHost: '127.0.0.1', metroPort: 8081 },
      meta,
    } as never);
    expect(opened).toMatchObject({ ok: true });

    // The plugin shuts its runtime down at the end of the booking, before the lease expires.
    await vi.advanceTimersByTimeAsync(BOOKING_ENDS_IN_MS + LEASE_TTL_MS);
    // The teardown loads modules, which fake time does not wait for.
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_EXIT_MS / 2);
      expect(exited).toBe(true);
    });
  } finally {
    const closing = runtime.close();
    await vi.advanceTimersByTimeAsync(30_000);
    await closing;
  }
});
