import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'vitest';
import {
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARTIFACT_COMPRESSED_BYTES,
} from '@agent-device/host-kit/archive';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { createDaemonProxyServer } from '@agent-device/proxy';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { cleanupUploadedArtifact } from '../../resources/artifact-tracking.ts';
import { createDaemonHttpServer } from '../http/http-server.ts';
import { reserveUploadCapacity } from '../upload-capacity.ts';

test('the staging budget admits one maximum-size archive and its expanded contents', () => {
  const reservation = reserveUploadCapacity('archive-tenant', MAX_ARTIFACT_COMPRESSED_BYTES);
  try {
    assert.doesNotThrow(() => reservation.addBytes(MAX_ARCHIVE_EXPANDED_BYTES));
  } finally {
    reservation.release();
  }
});

test('legacy uploads use the same staged capacity over direct and proxied HTTP', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'upload capacity')) return;
  const env = { ...process.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  const runtime = createRuntimeStateHandle();
  const server = await runtime.run(() =>
    createDaemonHttpServer({
      token: 'test-token',
      env,
      cwd: process.cwd(),
      handleRequest: async () => ({ ok: true, data: {} }),
    }),
  );
  try {
    const port = await listenOnLoopback(server);
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer test-token', 'x-agent-device-tenant': 'tenant-a' };
    const emptyHash = createHash('sha256').update('').digest('hex');
    const declaredBytes = Buffer.byteLength('new-app');
    for (const [index, sizeBytes] of [
      MAX_ARTIFACT_COMPRESSED_BYTES,
      MAX_ARTIFACT_COMPRESSED_BYTES,
      MAX_ARTIFACT_COMPRESSED_BYTES - declaredBytes,
    ].entries()) {
      const preflight = await fetch(`${base}/upload/preflight`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          sha256: emptyHash,
          uploadAttemptId: randomUUID(),
          fileName: `empty-${index}.apk`,
          sizeBytes,
          artifactType: 'file',
        }),
      });
      assert.equal(preflight.status, 200);
      await preflight.json();
    }

    const uploadLegacy = (origin: string, token: string) =>
      fetch(`${origin}/upload`, {
        method: 'POST',
        headers: {
          ...auth,
          authorization: `Bearer ${token}`,
          'x-artifact-type': 'file',
          'x-artifact-filename': 'new.apk',
          'content-length': String(declaredBytes),
        },
        body: 'new-app',
      });
    const admittedWithDeclaredLength = await uploadLegacy(base, 'test-token');
    assert.equal(admittedWithDeclaredLength.status, 200);
    const retainedId = ((await admittedWithDeclaredLength.json()) as { uploadId: string }).uploadId;

    const full = await uploadLegacy(base, 'test-token');
    assert.equal(full.status, 503);
    const refusal = (await full.json()) as { reason?: string };
    assert.equal(refusal.reason, 'UPLOAD_CAPACITY_EXCEEDED');

    runtime.run(() => cleanupUploadedArtifact(retainedId));
    const proxy = createDaemonProxyServer({
      upstreamBaseUrl: base,
      upstreamToken: 'test-token',
      clientToken: 'proxy-token',
    });
    try {
      const proxyPort = await listenOnLoopback(proxy);
      const admittedThroughProxy = await uploadLegacy(
        `http://127.0.0.1:${proxyPort}`,
        'proxy-token',
      );
      assert.equal(admittedThroughProxy.status, 200);
      const uploaded = (await admittedThroughProxy.json()) as { uploadId: string };
      assert.ok(uploaded.uploadId);
    } finally {
      await closeLoopbackServer(proxy);
    }
  } finally {
    try {
      await closeLoopbackServer(server);
    } finally {
      runtime.dispose();
    }
  }
});

test('capacity refusals disclose the exhausted dimension and limit without utilization', () => {
  const runtime = createRuntimeStateHandle();
  try {
    runtime.run(() => {
      assert.throws(
        () => reserveUploadCapacity('tenant-a', 7 * 1024 ** 3),
        (error: unknown) => {
          assert.deepEqual((error as { details: unknown }).details, {
            reason: 'UPLOAD_CAPACITY_EXCEEDED',
            resource: 'staged-upload',
            scope: 'tenant',
            dimension: 'bytes',
            limit: 6 * 1024 ** 3,
            retriable: true,
          });
          return true;
        },
      );
      for (let i = 0; i < 32; i++) reserveUploadCapacity('tenant-a', 0);
      assert.throws(
        () => reserveUploadCapacity('tenant-a', 0),
        (error: unknown) => {
          assert.equal((error as { details: { dimension: string } }).details.dimension, 'count');
          return true;
        },
      );
    });
  } finally {
    runtime.dispose();
  }
});

test('chunked uploads charge shared bytes before the chunk reaches staging', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const runtime = createRuntimeStateHandle();
  const occupied = runtime.run(() => reserveUploadCapacity('tenant-a', 6 * 1024 ** 3 - 2));
  const env = { ...process.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  const server = await runtime.run(() =>
    createDaemonHttpServer({
      token: 'test-token',
      env,
      cwd: process.cwd(),
      handleRequest: async () => ({ ok: true }),
    }),
  );
  try {
    const port = await listenOnLoopback(server);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('abc'));
        controller.close();
      },
    });
    const response = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'x-agent-device-tenant': 'tenant-a',
        'x-artifact-type': 'file',
        'x-artifact-filename': 'app.apk',
      },
      body,
      duplex: 'half',
    } as RequestInit);
    assert.equal(response.status, 503);
    assert.equal(
      ((await response.json()) as { reason: string }).reason,
      'UPLOAD_CAPACITY_EXCEEDED',
    );
  } finally {
    occupied.release();
    await closeLoopbackServer(server);
    runtime.dispose();
  }
});
