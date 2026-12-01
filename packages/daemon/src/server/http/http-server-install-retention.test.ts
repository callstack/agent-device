import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import {
  closeLoopbackServer,
  createLiveTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { SessionStore } from '../../core/session-store.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  cleanupUploadedArtifact,
  prepareUploadedArtifact,
  trackUploadedArtifact,
} from '../../resources/artifact-tracking.ts';
import { handleInstallFromSourceDeploymentCommand } from '../../sessions/handlers/session-app-source-deployment.ts';
import { createDaemonHttpServer } from './http-server.ts';

async function callRpc(port: number, method: string, params: Record<string, unknown>) {
  return await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'retention', method, params }),
  });
}

test('HTTP install retention rejects supplied invalid values before dispatch and preserves valid values', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'HTTP install retention')) return;
  const received: unknown[] = [];
  const server = await createDaemonHttpServer({
    token: 'test-token',
    ...createLiveTestHostEnvironment(),
    handleRequest: async (req) => {
      received.push(req.meta?.materializedPathRetentionMs);
      return { ok: true, data: {} };
    },
  });
  try {
    const port = await listenOnLoopback(server);
    const params = {
      platform: 'android',
      source: { kind: 'url', url: 'https://example.com/app.apk' },
      retainPaths: true,
    };
    for (const retentionMs of [1.5, 0, -1, 2_147_483_648, '60000', null]) {
      const response = await callRpc(port, 'agent_device.install_from_source', {
        ...params,
        retentionMs,
      });
      assert.equal(response.status, 400);
      const body = (await response.json()) as { error?: { data?: { code?: string } } };
      assert.equal(body.error?.data?.code, 'INVALID_ARGS');
    }
    assert.deepEqual(received, []);
    for (const retentionMs of [1, 2_147_483_647, undefined]) {
      const response = await callRpc(port, 'agent_device.install_from_source', {
        ...params,
        retentionMs,
      });
      assert.equal(response.status, 200);
      await response.json();
    }
    assert.deepEqual(received, [1, 2_147_483_647, undefined]);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('HTTP install rejection leaves an uploaded artifact available', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'HTTP install retention')) return;
  const host = createLiveTestHostEnvironment();
  const root = mkdtempForTestSync('agent-device-retention-upload-');
  const tempDir = path.join(root, 'upload');
  fs.mkdirSync(tempDir);
  const artifactPath = path.join(tempDir, 'app.apk');
  fs.writeFileSync(artifactPath, 'uploaded-apk');
  const uploadId = trackUploadedArtifact({ artifactPath, tempDir });
  const sessionStore = new SessionStore(path.join(root, 'sessions'), host);
  const server = await createDaemonHttpServer({
    token: 'test-token',
    ...host,
    handleRequest: async (req) =>
      await handleInstallFromSourceDeploymentCommand({
        req,
        sessionName: req.session ?? 'default',
        sessionStore,
        platformServices: daemonPlatformServicesFixture(),
      }),
  });
  try {
    const port = await listenOnLoopback(server);
    const response = await callRpc(port, 'agent_device.command', {
      command: 'install_source',
      flags: { platform: 'android' },
      meta: {
        installSource: { kind: 'path', path: 'uploaded.apk' },
        uploadedArtifactId: uploadId,
        retainMaterializedPaths: true,
        materializedPathRetentionMs: 1.5,
      },
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: { data?: { code?: string } } };
    assert.equal(body.error?.data?.code, 'INVALID_ARGS');
    assert.equal(prepareUploadedArtifact(uploadId), artifactPath);
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), 'uploaded-apk');
  } finally {
    cleanupUploadedArtifact(uploadId);
    await closeLoopbackServer(server);
  }
});

test('HTTP upload and install dispatch resolve the same declared tenant without an auth hook', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'HTTP upload and install')) return;
  const host = createLiveTestHostEnvironment();
  const env = { ...host.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  let uploadedId: string | undefined;
  const server = await createDaemonHttpServer({
    token: 'test-token',
    ...host,
    env,
    handleRequest: async (req) => {
      assert.equal(req.command, 'install');
      assert.equal(req.meta?.tenantId, 'tenant-a');
      assert.equal(req.meta?.uploadedArtifactId, uploadedId);
      const artifactPath = prepareUploadedArtifact(uploadedId!, req.meta?.tenantId);
      assert.equal(fs.readFileSync(artifactPath, 'utf8'), 'uploaded-apk');
      return { ok: true, data: { installed: true } };
    },
  });
  try {
    const port = await listenOnLoopback(server);
    const upload = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'x-agent-device-tenant': 'tenant-a',
        'x-artifact-type': 'file',
        'x-artifact-filename': 'app.apk',
      },
      body: 'uploaded-apk',
    });
    assert.equal(upload.status, 200);
    uploadedId = ((await upload.json()) as { uploadId: string }).uploadId;
    const install = await callRpc(port, 'agent_device.command', {
      command: 'install',
      positionals: ['app.apk'],
      meta: { tenantId: 'tenant-a', uploadedArtifactId: uploadedId },
    });
    assert.equal(install.status, 200);
    assert.equal(((await install.json()) as { result?: { ok: boolean } }).result?.ok, true);
  } finally {
    if (uploadedId) cleanupUploadedArtifact(uploadedId);
    await closeLoopbackServer(server);
  }
});

test('HTTP leased resumable upload remains readable by install dispatch', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'leased resumable upload')) return;
  const host = createLiveTestHostEnvironment();
  const env = { ...host.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-a',
    leaseProvider: 'proxy',
    deviceKey: 'android:emulator:example',
    clientId: 'client-a',
  });
  assert.throws(
    () => leaseRegistry.getLease({ leaseId: lease.leaseId, tenantId: 'tenant-a', runId: 'run-a' }),
    { code: 'UNAUTHORIZED', details: { reason: 'LEASE_SCOPE_REQUIRED' } },
  );
  let uploadedId: string | undefined;
  const server = await createDaemonHttpServer({
    token: 'test-token',
    ...host,
    env,
    leaseRegistry,
    handleRequest: async (req) => {
      assert.equal(req.command, 'install');
      const artifactPath = prepareUploadedArtifact(
        uploadedId!,
        req.meta?.tenantId,
        req.meta?.leaseId,
      );
      assert.equal(fs.readFileSync(artifactPath, 'utf8'), 'leased-apk');
      return { ok: true, data: { installed: true } };
    },
  });
  try {
    const port = await listenOnLoopback(server);
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: 'Bearer test-token',
      'x-agent-device-tenant': 'tenant-a',
      'x-agent-device-lease-id': lease.leaseId,
    };
    const wrongRun = await fetch(`${base}/upload/preflight`, {
      method: 'POST',
      headers: { ...headers, 'x-agent-device-run-id': 'run-b', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(wrongRun.status, 401);
    const wrongTenant = await fetch(`${base}/upload/preflight`, {
      method: 'POST',
      headers: {
        ...headers,
        'x-agent-device-tenant': 'tenant-b',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(wrongTenant.status, 401);
    const preflight = await fetch(`${base}/upload/preflight`, {
      method: 'POST',
      headers: {
        ...headers,
        'x-agent-device-lease-id': lease.leaseId.toUpperCase(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        uploadAttemptId: randomUUID(),
        sha256: createHash('sha256').update('leased-apk').digest('hex'),
        fileName: 'app.apk',
        sizeBytes: Buffer.byteLength('leased-apk'),
        artifactType: 'file',
      }),
    });
    assert.equal(preflight.status, 200);
    const ticket = (await preflight.json()) as { uploadId: string; upload: { url: string } };
    const chunk = await fetch(ticket.upload.url, {
      method: 'PUT',
      headers,
      body: 'leased-apk',
    });
    assert.equal(chunk.status, 200);
    const finalize = await fetch(`${base}/upload/finalize`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: ticket.uploadId }),
    });
    assert.equal(finalize.status, 200);
    uploadedId = ((await finalize.json()) as { uploadId: string }).uploadId;
    const install = await callRpc(port, 'agent_device.command', {
      command: 'install',
      positionals: ['app.apk'],
      meta: {
        tenantId: 'tenant-a',
        runId: 'run-a',
        leaseId: lease.leaseId,
        uploadedArtifactId: uploadedId,
      },
    });
    assert.equal(install.status, 200);
    assert.equal(((await install.json()) as { result?: { ok: boolean } }).result?.ok, true);
  } finally {
    if (uploadedId) cleanupUploadedArtifact(uploadedId);
    await closeLoopbackServer(server);
  }
});
