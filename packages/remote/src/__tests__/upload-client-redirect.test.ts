// A direct-upload ticket whose PUT redirects to another origin must not reach that origin, and the
// upload must still finish through the legacy route on the daemon itself.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { uploadArtifact } from '../upload-client.ts';

async function startServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  server.unref();
  const port = await listenOnLoopback(server);
  return { baseUrl: `http://127.0.0.1:${port}`, close: () => closeLoopbackServer(server) };
}

function answerJson(res: http.ServerResponse, body: unknown): void {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

test.for([307, 308])(
  'a direct upload redirected cross-origin with %i falls back to the legacy route',
  async (status, t) => {
    if (await skipWhenLoopbackUnavailable(t, 'upload redirect coverage')) return;
    const foreignRequests: string[] = [];
    const foreign = await startServer((req, res) => {
      foreignRequests.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => res.end());
    });
    const daemonRequests: string[] = [];
    const daemon = await startServer((req, res) => {
      daemonRequests.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => {
        if (req.url === '/upload/preflight') {
          const url = `${daemon.baseUrl}/upload/direct/t`;
          return answerJson(res, { ok: true, uploadId: 't', upload: { url, headers: {} } });
        }
        if (req.url === '/upload/direct/t') {
          res.statusCode = status;
          res.setHeader('location', `${foreign.baseUrl.replace('127.0.0.1', 'localhost')}/x`);
          return res.end();
        }
        answerJson(res, { ok: true, uploadId: 'legacy-upload' });
      });
    });
    const localPath = path.join(mkdtempForTestSync('agent-device-upload-redirect-'), 'app.apk');
    fs.writeFileSync(localPath, 'apk-bytes');

    try {
      const uploadId = await uploadArtifact({
        localPath,
        baseUrl: daemon.baseUrl,
        token: 'daemon-token',
        env: process.env,
      });
      assert.equal(uploadId, 'legacy-upload');
      assert.deepEqual(daemonRequests, [
        'POST /upload/preflight',
        'PUT /upload/direct/t',
        'POST /upload',
      ]);
      assert.deepEqual(foreignRequests, []);
    } finally {
      await daemon.close();
      await foreign.close();
    }
  },
);

const CROSS_ORIGIN = 'cross-origin';

test.for([
  { leg: 'preflight', status: 307, target: '/moved' },
  { leg: 'preflight', status: 302, target: CROSS_ORIGIN },
  { leg: 'finalize', status: 302, target: '/moved' },
  { leg: 'finalize', status: 308, target: CROSS_ORIGIN },
])(
  'a $leg answered with a $status redirect to $target is not followed, and the upload goes legacy',
  async ({ leg, status, target }, t) => {
    if (await skipWhenLoopbackUnavailable(t, 'upload redirect coverage')) return;
    const foreignRequests: string[] = [];
    const foreign = await startServer((req, res) => {
      foreignRequests.push(`${req.method} ${req.url} token=${req.headers['x-agent-device-token']}`);
      req.resume();
      req.on('end', () => res.end('{}'));
    });
    const daemonRequests: string[] = [];
    const daemon = await startServer((req, res) => {
      daemonRequests.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => {
        if (req.url === `/upload/${leg}`) {
          res.statusCode = status;
          const foreignUrl = `${foreign.baseUrl.replace('127.0.0.1', 'localhost')}/x`;
          res.setHeader('location', target === CROSS_ORIGIN ? foreignUrl : target);
          return res.end();
        }
        if (req.url === '/upload/preflight') {
          const url = `${daemon.baseUrl}/upload/direct/t`;
          return answerJson(res, { ok: true, uploadId: 't', upload: { url, headers: {} } });
        }
        answerJson(res, { ok: true, uploadId: 'legacy-upload' });
      });
    });
    const localPath = path.join(mkdtempForTestSync('agent-device-upload-redirect-'), 'app.apk');
    fs.writeFileSync(localPath, 'apk-bytes');

    try {
      const uploadId = await uploadArtifact({
        localPath,
        baseUrl: daemon.baseUrl,
        token: 'daemon-token',
        env: process.env,
      });
      assert.equal(uploadId, 'legacy-upload');
      assert.deepEqual(
        daemonRequests,
        leg === 'preflight'
          ? ['POST /upload/preflight', 'POST /upload']
          : [
              'POST /upload/preflight',
              'PUT /upload/direct/t',
              'POST /upload/finalize',
              'POST /upload',
            ],
      );
      assert.deepEqual(foreignRequests, []);
    } finally {
      await daemon.close();
      await foreign.close();
    }
  },
);

const REFUSAL_ROUTES = ['POST /upload/preflight', 'PUT /upload/direct/t', 'POST /upload/finalize'];

test.for(REFUSAL_ROUTES)(
  'a typed refusal at %s ends the upload with its reason and no legacy fallback',
  async (refusedRoute, t) => {
    if (await skipWhenLoopbackUnavailable(t, 'upload refusal coverage')) return;
    const daemonRequests: string[] = [];
    const daemon = await startServer((req, res) => {
      const route = `${req.method} ${req.url}`;
      daemonRequests.push(route);
      req.resume();
      req.on('end', () => {
        if (route === refusedRoute) {
          res.statusCode = 403;
          return answerJson(res, {
            ok: false,
            error: 'Refused',
            code: 'UNAUTHORIZED',
            reason: 'LEASE_SESSION_MISMATCH',
          });
        }
        if (req.url === '/upload/preflight') {
          const url = `${daemon.baseUrl}/upload/direct/t`;
          return answerJson(res, { ok: true, uploadId: 't', upload: { url, headers: {} } });
        }
        if (req.url === '/upload/direct/t') return res.end('ok');
        answerJson(res, { ok: true, uploadId: 'legacy-upload' });
      });
    });
    const localPath = path.join(mkdtempForTestSync('agent-device-upload-refusal-'), 'app.apk');
    fs.writeFileSync(localPath, 'apk-bytes');

    try {
      await assert.rejects(
        uploadArtifact({ localPath, baseUrl: daemon.baseUrl, token: 'token', env: process.env }),
        { message: 'Refused', code: 'UNAUTHORIZED', details: { reason: 'LEASE_SESSION_MISMATCH' } },
      );
      const refusedAt = REFUSAL_ROUTES.indexOf(refusedRoute);
      assert.deepEqual(daemonRequests, REFUSAL_ROUTES.slice(0, refusedAt + 1));
    } finally {
      await daemon.close();
    }
  },
);

test('a ticket that expires between preflight and PUT completes through the legacy upload', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'expired ticket coverage')) return;
  const daemonRequests: string[] = [];
  const daemon = await startServer((req, res) => {
    daemonRequests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      if (req.url === '/upload/preflight') {
        const url = `${daemon.baseUrl}/upload/direct/t`;
        return answerJson(res, { ok: true, uploadId: 't', upload: { url, headers: {} } });
      }
      if (req.url === '/upload/direct/t') {
        res.statusCode = 404;
        return answerJson(res, {
          ok: false,
          error: 'Expired',
          code: 'NOT_FOUND',
          reason: 'RESOURCE_EXPIRED',
        });
      }
      answerJson(res, { ok: true, uploadId: 'legacy-upload' });
    });
  });
  const localPath = path.join(mkdtempForTestSync('agent-device-upload-expired-'), 'app.apk');
  fs.writeFileSync(localPath, 'apk-bytes');

  try {
    const uploadId = await uploadArtifact({
      localPath,
      baseUrl: daemon.baseUrl,
      token: 'token',
      env: process.env,
    });
    assert.equal(uploadId, 'legacy-upload');
    assert.equal(daemonRequests.at(-1), 'POST /upload');
  } finally {
    await daemon.close();
  }
});

test.for(['/upload/preflight', '/upload/direct/t'])(
  'a revoked lease at %s ends the upload without the legacy route',
  async (refusingRoute, t) => {
    if (await skipWhenLoopbackUnavailable(t, 'revoked lease coverage')) return;
    const daemonRequests: string[] = [];
    const daemon = await startServer((req, res) => {
      daemonRequests.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => {
        if (req.url === refusingRoute) {
          res.statusCode = 401;
          return answerJson(res, {
            ok: false,
            error: 'Lease revoked',
            code: 'UNAUTHORIZED',
            reason: 'LEASE_REVOKED',
          });
        }
        if (req.url === '/upload/preflight') {
          const url = `${daemon.baseUrl}/upload/direct/t`;
          return answerJson(res, { ok: true, uploadId: 't', upload: { url, headers: {} } });
        }
        answerJson(res, { ok: true, uploadId: 'legacy-upload' });
      });
    });
    const localPath = path.join(mkdtempForTestSync('agent-device-upload-revoked-'), 'app.apk');
    fs.writeFileSync(localPath, 'apk-bytes');

    try {
      await assert.rejects(
        uploadArtifact({ localPath, baseUrl: daemon.baseUrl, token: 'token', env: process.env }),
        (error: { code?: string; details?: { reason?: string } }) =>
          error.code === 'UNAUTHORIZED' && error.details?.reason === 'LEASE_REVOKED',
      );
      assert.ok(!daemonRequests.includes('POST /upload'), daemonRequests.join(', '));
    } finally {
      await daemon.close();
    }
  },
);
