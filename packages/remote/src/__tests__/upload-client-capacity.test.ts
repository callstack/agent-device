import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, vi } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { uploadArtifact } from '../upload-client.ts';

test('a typed preflight capacity refusal never falls back to the legacy route', async () => {
  const dir = mkdtempForTestSync('upload-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, reason: 'UPLOAD_CAPACITY_EXCEEDED' }));
    });
  });
  try {
    const port = await listenOnLoopback(server);
    await assert.rejects(
      uploadArtifact({
        localPath: file,
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
        env: process.env,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'details' in error &&
        (error.details as { reason?: string }).reason === 'UPLOAD_CAPACITY_EXCEEDED',
    );
    assert.deepEqual(requests, ['POST /upload/preflight']);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('a typed finalize capacity refusal never retries or falls back to legacy', async () => {
  const dir = mkdtempForTestSync('upload-finalize-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const requests: string[] = [];
  const runHeaders: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    runHeaders.push(req.headers['x-agent-device-run-id'] as string | undefined);
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/upload/preflight') {
        res.end(
          JSON.stringify({
            ok: true,
            uploadId: 'ticket-1',
            upload: {
              url: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload/direct/ticket-1`,
              headers: {},
            },
          }),
        );
      } else if (req.url === '/upload/finalize') {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, reason: 'UPLOAD_CAPACITY_EXCEEDED' }));
      } else {
        res.end(JSON.stringify({ ok: true, uploadId: 'ticket-1' }));
      }
    });
  });
  try {
    const port = await listenOnLoopback(server);
    await assert.rejects(
      uploadArtifact({
        localPath: file,
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
        leaseId: 'lease-1',
        runId: 'run-1',
        tenantId: 'tenant-1',
        env: process.env,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'details' in error &&
        (error.details as { reason?: string }).reason === 'UPLOAD_CAPACITY_EXCEEDED',
    );
    assert.deepEqual(requests, [
      'POST /upload/preflight',
      'PUT /upload/direct/ticket-1',
      'POST /upload/finalize',
    ]);
    assert.deepEqual(runHeaders, ['run-1', 'run-1', 'run-1']);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('legacy fallback streams a file replaced between sizing and hashing', async () => {
  const dir = mkdtempForTestSync('upload-legacy-run-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'legacy-payload');
  const replacement = 'a different-sized payload';
  const statSync = fs.statSync.bind(fs);
  let stats = 0;
  const stat = vi
    .spyOn(fs, 'statSync')
    .mockImplementation((...args: Parameters<typeof fs.statSync>) => {
      const result = statSync(...args);
      if (args[0] === file && ++stats === 2) fs.writeFileSync(file, replacement);
      return result;
    });
  const requests: string[] = [];
  const runHeaders: Array<string | undefined> = [];
  const lengths: Array<string | undefined> = [];
  const encodings: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    runHeaders.push(req.headers['x-agent-device-run-id'] as string | undefined);
    lengths.push(req.headers['content-length']);
    encodings.push(req.headers['transfer-encoding']);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/upload/preflight') {
        res.statusCode = 404;
        res.end();
      } else {
        if (Buffer.concat(chunks).toString() !== replacement) {
          res.statusCode = 400;
          res.end('unexpected artifact bytes');
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, uploadId: 'legacy-1' }));
      }
    });
  });
  try {
    const port = await listenOnLoopback(server);
    const uploadId = await uploadArtifact({
      localPath: file,
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      leaseId: 'lease-1',
      runId: 'run-1',
      tenantId: 'tenant-1',
      env: process.env,
    });
    assert.equal(uploadId, 'legacy-1');
    assert.deepEqual(requests, ['POST /upload/preflight', 'POST /upload']);
    assert.deepEqual(runHeaders, ['run-1', 'run-1']);
    assert.equal(lengths[1], undefined);
    assert.equal(encodings[1], 'chunked');
  } finally {
    stat.mockRestore();
    await closeLoopbackServer(server);
  }
});

test('legacy capacity refusal retains its typed reason', async () => {
  const dir = mkdtempForTestSync('upload-legacy-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/upload/preflight') {
        res.statusCode = 404;
        res.end();
      } else {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, reason: 'UPLOAD_CAPACITY_EXCEEDED' }));
      }
    });
  });
  try {
    const port = await listenOnLoopback(server);
    await assert.rejects(
      uploadArtifact({
        localPath: file,
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
        env: process.env,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'details' in error &&
        (error.details as { reason?: string }).reason === 'UPLOAD_CAPACITY_EXCEEDED',
    );
  } finally {
    await closeLoopbackServer(server);
  }
});

test.for([400, 401, 403, 413])(
  'preflight refusal %i sends no file bytes or legacy request',
  async (status, t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const root = mkdtempForTestSync('upload-refused-owner-');
    const file = path.join(root, 'app.apk');
    fs.writeFileSync(file, 'never-transfer-this-payload');
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ ok: false, code: 'UNAUTHORIZED', reason: 'LEASE_SESSION_MISMATCH' }),
      );
    });
    try {
      const port = await listenOnLoopback(server);
      await assert.rejects(
        uploadArtifact({
          localPath: file,
          baseUrl: `http://127.0.0.1:${port}`,
          token: 'test-token',
          env: process.env,
        }),
        /before transfer/,
      );
      assert.deepEqual(requests, ['POST /upload/preflight']);
    } finally {
      await closeLoopbackServer(server);
    }
  },
);
