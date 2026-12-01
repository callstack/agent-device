import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import {
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_RUN_HEADER,
  DAEMON_HTTP_TENANT_HEADER,
} from '@agent-device/contracts/daemon-http';
import { uploadArtifact } from '../upload-client.ts';

const DIRECT_ROUTES = ['POST /upload/preflight', 'PUT /upload/t', 'POST /upload/finalize'];

const cases = [
  { flow: 'direct', host: '127.0.0.1', routes: DIRECT_ROUTES, unleased: '' },
  { flow: 'legacy', host: '', routes: ['POST /upload/preflight', 'POST /upload'], unleased: '' },
  { flow: 'direct', host: 'localhost', routes: DIRECT_ROUTES, unleased: 'PUT /upload/t' },
] as const;

test('upload forwards tenant, lease and run only to daemon-bound routes', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  for (const { flow, host, routes, unleased } of cases) {
    const directory = mkdtempForTestSync(`agent-device-upload-lease-${randomUUID()}-`);
    const localPath = path.join(directory, 'app.apk');
    fs.writeFileSync(localPath, `${flow}-payload`);
    let headers = new Map<string, unknown>();
    let baseUrl = '';
    const server = http.createServer((req, res) => {
      void (async () => {
        headers.set(`${req.method} ${req.url}`, [
          req.headers[DAEMON_HTTP_LEASE_HEADER],
          req.headers[DAEMON_HTTP_RUN_HEADER],
          req.headers[DAEMON_HTTP_TENANT_HEADER],
        ]);
        for await (const chunk of req) void chunk;
        res.setHeader('content-type', 'application/json');
        if (req.url !== '/upload/preflight')
          return res.end(JSON.stringify({ ok: true, uploadId: 'done' }));
        if (flow === 'legacy') return res.end(JSON.stringify({ ok: true, cacheHit: false }));
        const url = `${baseUrl.replace('127.0.0.1', host)}/upload/t`;
        res.end(JSON.stringify({ ok: true, uploadId: 't', upload: { url, headers: {} } }));
      })().catch((error) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    });
    server.unref();
    try {
      const port = await listenOnLoopback(server);
      baseUrl = `http://127.0.0.1:${port}`;
      for (const leaseId of ['lease-1', undefined]) {
        headers = new Map();
        await uploadArtifact({
          localPath,
          baseUrl,
          token: 'test-token',
          env: process.env,
          leaseId,
          runId: leaseId ? 'run-a' : undefined,
          tenantId: 'tenant-a',
        });
        const expected = routes.map((route) => [
          route,
          [
            route === unleased ? undefined : leaseId,
            route === unleased ? undefined : leaseId ? 'run-a' : undefined,
            route === unleased ? undefined : 'tenant-a',
          ],
        ]);
        assert.deepEqual([...headers], expected);
      }
    } finally {
      await closeLoopbackServer(server);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});
