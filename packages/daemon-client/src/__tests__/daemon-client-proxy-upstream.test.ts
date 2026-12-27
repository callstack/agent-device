import { unlinkSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';

const mocks = vi.hoisted(() => ({
  ensureStartedDaemon: vi.fn(),
  health: vi.fn(async () => ({
    service: 'agent-device-daemon',
    statusCode: 200,
    instanceId: 'listener',
  })),
}));
vi.mock('../daemon-client-transport.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-client-transport.ts')>()),
  readRemoteDaemonHealth: mocks.health,
}));

vi.mock('../daemon-client-lifecycle.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-client-lifecycle.ts')>()),
  ensureStartedDaemon: mocks.ensureStartedDaemon,
}));

import { ensureProxyUpstreamDaemon } from '../daemon-client-proxy-upstream.ts';

test('the proxy upstream is the managed local HTTP daemon of the resolved state dir', async () => {
  const stateDir = mkdtempForTestSync('agent-device-proxy-upstream-');
  mocks.ensureStartedDaemon.mockResolvedValue({
    info: { httpPort: 54321, token: 'daemon-secret', pid: 4242 },
    startedByClient: false,
  });

  const upstream = await ensureProxyUpstreamDaemon({
    stateDir,
    host: createTestHostEnvironment({
      env: { AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:1' },
    }),
  });

  expect(upstream).toMatchObject({
    httpPort: 54321,
    token: 'daemon-secret',
    stateDir: resolveDaemonPaths(stateDir).baseDir,
  });
  const settings = mocks.ensureStartedDaemon.mock.calls[0]![0];
  expect(settings).toMatchObject({
    retireIncompatibleContender: true,
    transportPreference: 'http',
    serverMode: 'http',
  });
  assert.equal(settings.remoteBaseUrl, undefined);
});

test('the bound daemon must still own the registered endpoint and token', async () => {
  const stateDir = mkdtempForTestSync('proxy-current-');
  const info = {
    pid: process.pid,
    httpPort: 54321,
    token: 'original',
    port: 54322,
    processStartTime: 'start',
    httpInstanceId: 'listener',
  };
  mocks.ensureStartedDaemon.mockResolvedValue({ info, startedByClient: false });
  const upstream = await ensureProxyUpstreamDaemon({ stateDir, host: createTestHostEnvironment() });
  expect(await upstream.isCurrent()).toBe(false);
  const { infoPath } = resolveDaemonPaths(stateDir);
  writeFileSync(infoPath, JSON.stringify(info));
  expect(await upstream.isCurrent()).toBe(true);
  mocks.health.mockResolvedValueOnce({
    service: 'agent-device-daemon',
    statusCode: 200,
    instanceId: 'other',
  });
  expect(await upstream.isCurrent()).toBe(false);
  mocks.health.mockResolvedValueOnce({ service: '', statusCode: 404, instanceId: '' });
  await expect(upstream.assertCurrent()).rejects.toMatchObject({
    details: { reason: 'daemon_registration_unproven' },
  });
  for (const change of [
    { httpInstanceId: 'replacement' },
    { httpPort: 54323 },
    { token: 'changed' },
    { pid: process.pid + 1 },
    { processStartTime: 'changed' },
    { processStartTime: undefined },
  ]) {
    writeFileSync(infoPath, JSON.stringify({ ...info, ...change }));
    expect(await upstream.isCurrent()).toBe(false);
  }
});

test('matching registrations without a start time require a full ensure', async () => {
  const stateDir = mkdtempForTestSync('proxy-missing-start-');
  const info = {
    pid: process.pid,
    httpPort: 54321,
    token: 'original',
    port: 54322,
    httpInstanceId: 'listener',
  };
  mocks.ensureStartedDaemon.mockResolvedValue({ info, startedByClient: false });
  const upstream = await ensureProxyUpstreamDaemon({ stateDir, host: createTestHostEnvironment() });
  writeFileSync(resolveDaemonPaths(stateDir).infoPath, JSON.stringify(info));
  expect(await upstream.isCurrent()).toBe(false);
});

test('registration refusals survive the reuse check and clear on repair', async () => {
  const stateDir = mkdtempForTestSync('proxy-repair-');
  const info = {
    pid: process.pid,
    httpPort: 54321,
    token: 'original',
    port: 54322,
    processStartTime: 'start',
    httpInstanceId: 'listener',
  };
  mocks.ensureStartedDaemon.mockResolvedValue({ info, startedByClient: false });
  const upstream = await ensureProxyUpstreamDaemon({ stateDir, host: createTestHostEnvironment() });
  const { infoPath, lockPath } = resolveDaemonPaths(stateDir);
  writeFileSync(infoPath, '{');
  await expect(upstream.isCurrent()).rejects.toMatchObject({
    details: { reason: 'daemon-record-unreadable' },
  });
  writeFileSync(infoPath, JSON.stringify(info));
  expect(await upstream.isCurrent()).toBe(true);
  writeFileSync(lockPath, 'not a lock directory');
  await expect(upstream.isCurrent()).rejects.toMatchObject({
    details: { reason: 'daemon_registration_unproven' },
  });
  unlinkSync(lockPath);
  expect(await upstream.isCurrent()).toBe(true);
});
