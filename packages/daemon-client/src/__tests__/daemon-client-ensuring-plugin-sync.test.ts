import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock('@agent-device/plugins/plugin-sync', () => ({
  prepareInstalledPlugins: vi.fn(async () => {
    order.push('sync');
    return { kind: 'current' };
  }),
  // The requestless ensure binds the installed reader; no selection here, so it answers none, but
  // the order records that the reader is resolved between the sync and the launch.
  resolveDarwinIdentityReader: vi.fn(async () => {
    order.push('reader');
    return undefined;
  }),
}));

vi.mock('../daemon-client-startup.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-client-startup.ts')>()),
  // Records the launch, then stops before any spawn.
  startLocalDaemon: vi.fn(async () => {
    order.push('start');
    throw new Error('launch stopped by the test');
  }),
}));

vi.mock('../daemon-client-lifecycle.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-client-lifecycle.ts')>()),
  ensureStartedDaemon: vi.fn(async () => {
    order.push('start');
    throw new Error('launch stopped by the test');
  }),
}));

vi.mock('@agent-device/daemon-contracts/daemon-registration-owner', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@agent-device/daemon-contracts/daemon-registration-owner')
    >();
  return { ...actual, createOwnedReplayStateDir: vi.fn(actual.createOwnedReplayStateDir) };
});

import path from 'node:path';
import { prepareInstalledPlugins } from '@agent-device/plugins/plugin-sync';
import { startLocalDaemon } from '../daemon-client-startup.ts';
import { createOwnedReplayStateDir } from '@agent-device/daemon-contracts/daemon-registration-owner';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { withEnsuredDaemon } from '../daemon-client-ensuring.ts';
import * as ensureModule from '../daemon-client-ensure.ts';
import { ensureProxyUpstreamDaemon } from '../daemon-client-proxy-upstream.ts';
import { createEnsuredDaemonTransport, ensureDaemon } from '../index.ts';
import type { sendToDaemon } from '../index.ts';

afterEach(() => {
  order.length = 0;
  vi.mocked(prepareInstalledPlugins).mockClear();
  vi.mocked(startLocalDaemon).mockClear();
  vi.restoreAllMocks();
});

function request(command: string): Parameters<typeof sendToDaemon>[0] {
  return {
    session: 'default',
    command,
    positionals: [],
    flags: { stateDir: mkdtempForTestSync('plugin-sync-ensure-') },
  } as Parameters<typeof sendToDaemon>[0];
}

function ensuringTransport() {
  vi.spyOn(ensureModule, 'ensureDaemon').mockImplementation(async () => {
    order.push('ensure');
    return undefined as never;
  });
  return withEnsuredDaemon(async (req) => {
    order.push(`send ${req.command}`);
    return { ok: true, data: {} };
  });
}

test('a request that may load plugins syncs them before the daemon is ensured', async () => {
  await ensuringTransport()(request('snapshot'));
  assert.deepEqual(order, ['sync', 'ensure', 'send snapshot']);
});

test('teardown and unknown commands keep the committed selection', async () => {
  await ensuringTransport()(request('close'));
  await ensuringTransport()(request('snapshto'));
  assert.deepEqual(order, ['ensure', 'send close', 'ensure', 'send snapshto']);
});

test('cancelling during the sync settles the caller and starts no daemon', async () => {
  vi.mocked(prepareInstalledPlugins).mockImplementationOnce(() => new Promise(() => {}));
  const controller = new AbortController();
  const sending = ensuringTransport()(request('snapshot'), { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  await assert.rejects(sending);
  assert.deepEqual(order, []);
});

test('a requestless SDK ensure prepares plugins before it starts a daemon', async () => {
  const stateDir = mkdtempForTestSync('plugin-sync-sdk-');
  await assert.rejects(ensureDaemon({ stateDir }), /launch stopped by the test/);
  assert.deepEqual(order, ['sync', 'reader', 'start']);
});

test("a requestless SDK ensure prepares plugins and launches on the caller's host", async () => {
  const stateDir = mkdtempForTestSync('plugin-sync-sdk-host-');
  const host = createTestHostEnvironment({
    env: { HOME: path.dirname(stateDir), AGENT_DEVICE_TEST_LAUNCH_MARKER: 'lease-1' },
    cwd: path.dirname(stateDir),
  });
  await assert.rejects(ensureDaemon({ stateDir, host }), /launch stopped by the test/);

  assert.equal(process.env.AGENT_DEVICE_TEST_LAUNCH_MARKER, undefined);
  assert.equal(vi.mocked(prepareInstalledPlugins).mock.calls[0]?.[0], host);
  const launched = vi.mocked(startLocalDaemon).mock.calls[0]?.[0];
  assert.equal(launched?.host, host);
  assert.equal(launched?.host.env.AGENT_DEVICE_TEST_LAUNCH_MARKER, 'lease-1');
});

test('an earlier exempt request does not suppress the next eligible one', async () => {
  const transport = ensuringTransport();
  const flags = request('close').flags;
  await transport({ ...request('close'), flags });
  await transport({ ...request('snapshot'), flags });
  assert.deepEqual(order, ['ensure', 'send close', 'sync', 'send snapshot']);
});

test('a canceled private replay stops before its state dir or daemon exists', async () => {
  let started!: () => void;
  const preparing = new Promise<void>((resolve) => (started = resolve));
  vi.mocked(prepareInstalledPlugins).mockImplementationOnce(() => {
    started();
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const host = createTestHostEnvironment({ env: {} });
  const sending = createEnsuredDaemonTransport({ host })(
    { session: 'default', command: 'replay', positionals: ['flow.ad'], flags: {} } as Parameters<
      typeof sendToDaemon
    >[0],
    { signal: controller.signal },
  );
  await preparing;
  controller.abort();

  await assert.rejects(
    sending,
    (error: unknown) =>
      (error as { details?: { reason?: unknown } }).details?.reason === 'request_canceled',
  );
  assert.equal(vi.mocked(createOwnedReplayStateDir).mock.calls.length, 0);
  assert.deepEqual(order, []);
});

test('the proxy upstream prepares plugins before it launches', async () => {
  const stateDir = mkdtempForTestSync('plugin-sync-proxy-');
  await assert.rejects(
    ensureProxyUpstreamDaemon({ stateDir, host: createTestHostEnvironment({ env: {} }) }),
    /launch stopped by the test/,
  );
  assert.deepEqual(order, ['sync', 'start']);
});
