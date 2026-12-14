import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { daemonRuntimeDepsFixture } from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { cleanupDownloadableArtifact } from '../../resources/artifact-tracking.ts';
import { leaseOutputsDir } from '../../resources/lease-outputs.ts';
import type { CommittedOutput, OutputReservation } from '@agent-device/contracts/device';
import {
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_TENANT_HEADER,
} from '@agent-device/contracts/daemon-http';
import type { DaemonRuntimeDeps } from './daemon-runtime-deps.ts';
import { startDaemonRuntime } from './daemon-runtime.ts';
import { trackTestArtifact } from '../../__tests__/support/track-test-artifact.ts';

async function startRuntime(
  stateDir: string,
  env: Record<string, string> = {},
  deps: Partial<DaemonRuntimeDeps> = {},
) {
  return await startDaemonRuntime({
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        ...env,
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
    composeDeps: daemonRuntimeDepsFixture(deps),
  });
}

async function downloadTrackedArtifact(env: Record<string, string>, awaitConsumption: boolean) {
  const stateDir = mkdtempForTestSync('agent-device-daemon-runtime-artifacts-');
  const artifactPath = path.join(stateDir, 'runtime-artifact.txt');
  fs.writeFileSync(artifactPath, 'runtime-artifact');
  const runtime = await startRuntime(stateDir, env);
  const artifactId = runtime.run(() =>
    trackTestArtifact({
      artifactPath,
      artifactType: 'runtime-artifact',
      fileName: 'runtime-artifact.txt',
    }),
  );
  try {
    const response = await fetch(
      `http://127.0.0.1:${runtime?.httpPort}/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: { authorization: `Bearer ${runtime?.token}`, connection: 'close' } },
    );
    const body = await response.text();
    if (awaitConsumption) {
      for (let attempt = 0; attempt < 20 && fs.existsSync(artifactPath); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    return { status: response.status, body, onDisk: fs.existsSync(artifactPath) };
  } finally {
    runtime.run(() => cleanupDownloadableArtifact(artifactId));
    await runtime.close();
  }
}

test('AGENT_DEVICE_RETAIN_ARTIFACTS keeps a downloaded artifact on disk', async () => {
  const download = await downloadTrackedArtifact({ AGENT_DEVICE_RETAIN_ARTIFACTS: '1' }, false);

  expect(download.status).toBe(200);
  expect(download.body).toBe('runtime-artifact');
  expect(download.onDisk).toBe(true);
});

test('a downloaded artifact is consumed when the daemon was not told to retain artifacts', async () => {
  const download = await downloadTrackedArtifact({ AGENT_DEVICE_RETAIN_ARTIFACTS: '' }, true);

  expect(download.status).toBe(200);
  expect(download.body).toBe('runtime-artifact');
  expect(download.onDisk).toBe(false);
});

test('a released lease downloads its last output once, also when artifacts are retained', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-runtime-lease-output-');
  const published: CommittedOutput[] = [];
  let reservation: OutputReservation | undefined;
  let liveAtRelease: boolean | undefined;
  const publish = async (text: string, kind: 'commit' | 'deliver') => {
    fs.writeFileSync(reservation!.sink.destination, text);
    published.push(await reservation![kind]());
  };
  const runtime = await startRuntime(
    stateDir,
    { AGENT_DEVICE_RETAIN_ARTIFACTS: '1' },
    {
      providerRuntimeIds: ['limrun'],
      leaseLifecycleProvider: {
        allocate: async (_lease, context) => {
          reservation = context?.outputs?.reserve('network-har', 'network.har');
          await publish('snapshot', 'commit');
          return {};
        },
        release: async () => {
          liveAtRelease = reservation?.live();
          await publish('final', 'deliver');
          return { release: 'confirmed', provider: {} };
        },
      },
    },
  );
  const headers = { authorization: `Bearer ${runtime.token}`, connection: 'close' };
  const baseUrl = `http://127.0.0.1:${runtime.httpPort}`;
  const scope = {
    session: 'har',
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'limrun',
    leaseBackend: 'ios-instance',
  };
  const leaseRpc = async (method: string, params: Record<string, unknown>) => {
    const response = await fetch(`${baseUrl}/rpc`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params: { ...scope, ...params } }),
    });
    const { result, error } = (await response.json()) as {
      result?: { data?: { lease?: { leaseId: string } } };
      error?: unknown;
    };
    expect(error).toBeUndefined();
    return result?.data;
  };
  const get = async (route: string, tenantId: string, leaseId?: string) => {
    const response = await fetch(`${baseUrl}${route}`, {
      headers: {
        ...headers,
        [DAEMON_HTTP_TENANT_HEADER]: tenantId,
        ...(leaseId ? { [DAEMON_HTTP_LEASE_HEADER]: leaseId } : {}),
      },
    });
    return { status: response.status, body: await response.text() };
  };
  try {
    const leaseId = (await leaseRpc('agent_device.lease.allocate', {}))?.lease?.leaseId;
    expect(path.dirname(published[0]!.path)).toBe(leaseOutputsDir(stateDir));
    expect(reservation?.live()).toBe(true);
    await leaseRpc('agent_device.lease.release', { leaseId });
    expect(liveAtRelease).toBe(false);
    const [snapshot, final] = published.map(({ artifactId }) => artifactId);
    const route = `/artifacts/${final}`;

    expect((await get(route, 'tenant-b', leaseId)).status).toBe(401);
    expect((await get(route, 'tenant-a')).status).toBe(401);
    expect((await get(route, 'tenant-a', 'lease-2')).status).toBe(401);
    expect(await get(route, 'tenant-a', leaseId)).toEqual({ status: 200, body: 'final' });

    await expect.poll(async () => (await get(route, 'tenant-a', leaseId)).status).toBe(404);
    for (const gone of [route, `/artifacts/${snapshot}`]) {
      expect((await get(gone, 'tenant-a', leaseId)).body).toContain('"reason":"har-expired"');
      expect((await get(gone, 'tenant-b', leaseId)).body).toContain('"reason":"RESOURCE_EXPIRED"');
    }
    const inventory = await get('/artifacts', 'tenant-a', leaseId);
    expect(JSON.parse(inventory.body)).toEqual({
      artifacts: [],
      expired: [snapshot, final].map((id) =>
        expect.objectContaining({ id, filename: 'network.har', reason: 'har-expired' }),
      ),
    });
    expect((await get('/artifacts', 'tenant-a')).body).toBe('{"artifacts":[]}');
  } finally {
    await runtime.close();
  }
});

test('a daemon clears the outputs an earlier one left, and only once it holds the lock', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-runtime-outputs-');
  const outputsDir = leaseOutputsDir(stateDir);
  fs.mkdirSync(outputsDir);
  const abandoned = path.join(outputsDir, 'abandoned.har');
  fs.writeFileSync(abandoned, 'left by a crash');
  const foreign = path.join(stateDir, 'outputs', 'mine.txt');
  fs.mkdirSync(path.dirname(foreign));
  fs.writeFileSync(foreign, 'of the user');
  const runtime = await startRuntime(stateDir);
  try {
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);

    fs.mkdirSync(outputsDir, { recursive: true });
    const held = path.join(outputsDir, 'held.har');
    fs.writeFileSync(held, 'of the running daemon');
    await expect(startRuntime(stateDir)).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(fs.existsSync(held)).toBe(true);
  } finally {
    await runtime.close();
  }
});
