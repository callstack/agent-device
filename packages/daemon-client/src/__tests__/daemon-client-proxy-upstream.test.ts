import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';

const mocks = vi.hoisted(() => ({ ensureStartedDaemon: vi.fn() }));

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
  const info = { pid: process.pid, httpPort: 54321, token: 'original', port: 54322 };
  mocks.ensureStartedDaemon.mockResolvedValue({ info, startedByClient: false });
  const upstream = await ensureProxyUpstreamDaemon({ stateDir, host: createTestHostEnvironment() });
  expect(await upstream.isCurrent()).toBe(false);
  const { infoPath } = resolveDaemonPaths(stateDir);
  writeFileSync(infoPath, JSON.stringify(info));
  expect(await upstream.isCurrent()).toBe(true);
  for (const change of [
    { httpPort: 54323 },
    { token: 'changed' },
    { pid: process.pid + 1 },
    { processStartTime: 'changed' },
  ]) {
    writeFileSync(infoPath, JSON.stringify({ ...info, ...change }));
    expect(await upstream.isCurrent()).toBe(false);
  }
});
