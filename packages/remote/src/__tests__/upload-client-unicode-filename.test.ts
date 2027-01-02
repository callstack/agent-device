import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import {
  decodeArtifactFilenameHeader,
  encodeArtifactFilenameHeader,
} from '@agent-device/contracts/daemon-http';
import { closeLoopbackServer, listenOnLoopback, mkdtempForTestSync } from '@agent-device/test-kit';
import { uploadArtifact as uploadArtifactOnHost } from '../upload-client.ts';

const uploadArtifact = (options: Omit<Parameters<typeof uploadArtifactOnHost>[0], 'env'>) =>
  uploadArtifactOnHost({ ...options, env: process.env });

const TEST_TOKEN = 'agent-device-upload-test-token';
const SCREENSHOT_NAME = 'Screenshot 2027-01-01 at 9.10.18\u202fAM.png';
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  tempDirs.length = 0;
});

test.each([
  { fileName: SCREENSHOT_NAME, encoded: encodeArtifactFilenameHeader(SCREENSHOT_NAME) },
  { fileName: '写真.png', encoded: "UTF-8''%E5%86%99%E7%9C%9F.png" },
  { fileName: '写真.apk', encoded: "UTF-8''%E5%86%99%E7%9C%9F.apk" },
  { fileName: 'photo.png', encoded: 'photo.png' },
  { fileName: '100%.png', encoded: '100%.png' },
])(
  'uploadArtifact fallback POST /upload carries $fileName without ERR_INVALID_CHAR',
  async ({ fileName, encoded }) => {
    const content = `${fileName}-payload`;
    const artifactPath = createTempFile(fileName, content);
    const seen: string[] = [];

    const server = await startServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/upload/preflight') {
        await readRequestBody(req);
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      if (req.method === 'POST' && req.url === '/upload') {
        const header = String(req.headers['x-artifact-filename'] ?? '');
        seen.push(header);
        assert.equal(header, encoded);
        assert.equal(decodeArtifactFilenameHeader(header), fileName);
        assert.equal((await readRequestBody(req)).toString('utf8'), content);
        sendJson(res, { ok: true, uploadId: 'upload-unicode' });
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    try {
      const uploadId = await uploadArtifact({
        localPath: artifactPath,
        baseUrl: server.baseUrl,
        token: TEST_TOKEN,
      });
      assert.equal(uploadId, 'upload-unicode');
      assert.deepEqual(seen, [encoded]);
    } finally {
      await server.close();
    }
  },
);

test('uploadArtifact fallback POST /upload is used after a direct-upload 502', async () => {
  const fileName = SCREENSHOT_NAME;
  const content = 'screenshot-payload';
  const artifactPath = createTempFile(fileName, content);
  const requests: string[] = [];

  const server = await startServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url === '/upload/preflight') {
      await readRequestBody(req);
      sendJson(res, {
        ok: true,
        cacheHit: false,
        uploadId: 'direct-1',
        upload: { url: `${server.baseUrl}/upload/direct/direct-1`, headers: {} },
      });
      return;
    }
    if (req.method === 'PUT' && req.url === '/upload/direct/direct-1') {
      await readRequestBody(req);
      res.statusCode = 502;
      res.end('bad gateway');
      return;
    }
    if (req.method === 'POST' && req.url === '/upload') {
      const header = String(req.headers['x-artifact-filename'] ?? '');
      assert.equal(decodeArtifactFilenameHeader(header), fileName);
      assert.equal((await readRequestBody(req)).toString('utf8'), content);
      sendJson(res, { ok: true, uploadId: 'upload-fallback' });
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  try {
    const uploadId = await uploadArtifact({
      localPath: artifactPath,
      baseUrl: server.baseUrl,
      token: TEST_TOKEN,
    });
    assert.equal(uploadId, 'upload-fallback');
    assert.equal(requests[0], 'POST /upload/preflight');
    assert.equal(requests.includes('PUT /upload/direct/direct-1'), true);
    assert.equal(requests.at(-1), 'POST /upload');
  } finally {
    await server.close();
  }
});

function createTempFile(filename: string, content: string): string {
  const dir = mkdtempForTestSync(`agent-device-upload-unicode-${randomUUID()}-`);
  tempDirs.push(dir);
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content);
  return filePath;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((error) => {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  server.unref();
  const port = await listenOnLoopback(server);
  return { baseUrl: `http://127.0.0.1:${port}`, close: () => closeLoopbackServer(server) };
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, body: unknown): void {
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}
