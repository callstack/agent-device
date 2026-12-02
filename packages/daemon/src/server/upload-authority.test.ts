import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'vitest';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { makeSession } from '../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../__tests__/support/store-factory.ts';
import { LeaseRegistry } from '../resources/lease-registry.ts';
import {
  cleanupUploadedArtifact,
  leaseVerifier,
  prepareUploadedArtifact,
} from '../resources/artifact-tracking.ts';
import { createDaemonHttpServer } from './http/http-server.ts';
import { admitUploadAuthority } from './upload-authority.ts';

function fixture() {
  const registry = new LeaseRegistry();
  const lease = registry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-a',
    retainOnClose: true,
  });
  const store = makeSessionStore();
  const ref = store.publish('default', makeSession('default', { lease }));
  return { registry, lease, store, ref };
}

test('upload admission pins canonical producer, checks supplied claims and session lifetime', () => {
  const { registry, lease, store, ref } = fixture();
  const controller = new AbortController();
  const admit = (headers: http.IncomingHttpHeaders, tenantId = 'tenant-a') =>
    admitUploadAuthority({
      req: { headers } as http.IncomingMessage,
      auth: { tenantId },
      leaseRegistry: registry,
      sessionStore: store,
      signal: controller.signal,
    });
  assert.throws(() => admit({ 'x-agent-device-session': 'default' }), /Send its lease id/);
  assert.throws(() => admit({ 'x-agent-device-lease-id': lease.leaseId }, 'tenant-b'), /tenant/);
  assert.throws(
    () => admit({ 'x-agent-device-lease-id': lease.leaseId, 'x-agent-device-run-id': 'wrong' }),
    /runId/,
  );
  const admitted = admit({
    'x-agent-device-lease-id': lease.leaseId.toUpperCase(),
    'x-agent-device-session': 'default',
  });
  assert.deepEqual(admitted.owner, {
    tenantId: 'tenant-a',
    leaseVerifier: leaseVerifier(lease.leaseId),
  });
  admitted.assertCurrent();
  store.retire(ref);
  store.publish('default', makeSession('default', { lease }));
  assert.throws(
    () => admitted.assertCurrent(),
    (error: unknown) =>
      (error as { details?: { reason: string } }).details?.reason === 'session_lifetime_ended',
  );
  admitted.release();
  admitted.release();
});

test('an upload lease pass protects work only while the transfer is wanted', () => {
  let now = Date.now();
  const registry = new LeaseRegistry({ now: () => now, minLeaseTtlMs: 1, defaultLeaseTtlMs: 10 });
  const lease = registry.allocateLease({ tenantId: 'tenant-a', runId: 'run-a' });
  const canceled = new AbortController();
  const authority = admitUploadAuthority({
    req: { headers: { 'x-agent-device-lease-id': lease.leaseId } } as http.IncomingMessage,
    auth: { tenantId: 'tenant-a' },
    leaseRegistry: registry,
    signal: canceled.signal,
  });
  now += 11;
  authority.assertCurrent();
  assert.ok(registry.inspectActiveLease(lease.leaseId));
  canceled.abort();
  assert.equal(registry.inspectActiveLease(lease.leaseId), undefined);
  authority.release();
});

test('hookless HTTP refuses a leased session before file bytes, then stages and consumes the admitted scope', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { registry, lease, store } = fixture();
  const runtime = createRuntimeStateHandle();
  const env = { ...process.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  const server = await runtime.run(() =>
    createDaemonHttpServer({
      token: 'test-token',
      cwd: process.cwd(),
      env,
      leaseRegistry: registry,
      sessionStore: store,
      handleRequest: async () => ({ ok: true }),
    }),
  );
  const port = await listenOnLoopback(server);
  let request: http.ClientRequest | undefined;
  try {
    const refused = await new Promise<number>((resolve, reject) => {
      request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/upload',
          method: 'POST',
          headers: {
            authorization: 'Bearer test-token',
            'x-agent-device-tenant': 'tenant-a',
            'x-agent-device-session': 'default',
            'x-artifact-type': 'file',
            'x-artifact-filename': 'app.apk',
            'content-length': '1000000',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        },
      );
      request.on('error', reject);
      request.flushHeaders();
    });
    assert.equal(refused, 401);
    request.destroy();
    const response = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'x-agent-device-tenant': 'tenant-a',
        'x-agent-device-session': 'default',
        'x-agent-device-lease-id': lease.leaseId,
        'x-artifact-type': 'file',
        'x-artifact-filename': 'app.apk',
      },
      body: 'app-bytes',
    });
    assert.equal(response.status, 200);
    const { uploadId } = (await response.json()) as { uploadId: string };
    runtime.run(() => {
      assert.throws(
        () => prepareUploadedArtifact(uploadId, { tenantId: 'tenant-a', leaseVerifier: null }),
        /belongs to a device lease/,
      );
      const artifact = prepareUploadedArtifact(uploadId, {
        tenantId: 'tenant-a',
        leaseVerifier: leaseVerifier(lease.leaseId),
      });
      assert.ok(artifact.endsWith('app.apk'));
      cleanupUploadedArtifact(uploadId);
    });
  } finally {
    request?.destroy();
    await closeLoopbackServer(server);
    runtime.dispose();
  }
});
