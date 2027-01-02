import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  decodeArtifactFilenameHeader,
  encodeArtifactFilenameHeader,
} from '@agent-device/contracts/daemon-http';
import {
  cleanupUploadedArtifact,
  prepareUploadedArtifact,
} from '../../resources/artifact-tracking.ts';
import { createDaemonHttpServer } from './http-server.ts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';

const TOKEN = 'daemon-secret';
const SCREENSHOT_NAME = 'Screenshot 2027-01-01 at 9.10.18\u202fAM.png';

test.each([SCREENSHOT_NAME, '写真.png', '写真.apk', 'photo.png', '100%.png', 'file%20name.png'])(
  'POST /upload keeps the original filename %s',
  async (fileName) => {
    await withUploadServer(async (port) => {
      const encoded = encodeArtifactFilenameHeader(fileName);
      const body = Buffer.from(`payload-${fileName}`);
      const response = await fetch(`http://127.0.0.1:${port}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-artifact-type': 'file',
          'x-artifact-filename': encoded,
          'content-type': 'application/octet-stream',
        },
        body,
      });
      assert.equal(response.status, 200);
      const payload = (await response.json()) as { ok?: boolean; uploadId?: string };
      assert.equal(payload.ok, true);
      assert.ok(payload.uploadId);
      try {
        const artifactPath = prepareUploadedArtifact(payload.uploadId);
        assert.equal(path.basename(artifactPath), fileName);
        assert.deepEqual(fs.readFileSync(artifactPath), body);
        assert.equal(decodeArtifactFilenameHeader(encoded), fileName);
      } finally {
        cleanupUploadedArtifact(payload.uploadId);
      }
    });
  },
);

test('POST /upload still accepts a raw ASCII filename from an older client', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  await withUploadServer(async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-artifact-type': 'file',
        'x-artifact-filename': 'file%20name.png',
        'content-type': 'application/octet-stream',
      },
      body: Buffer.from('legacy-bytes'),
    });
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { uploadId?: string };
    assert.ok(payload.uploadId);
    try {
      assert.equal(path.basename(prepareUploadedArtifact(payload.uploadId)), 'file%20name.png');
    } finally {
      cleanupUploadedArtifact(payload.uploadId);
    }
  });
});

async function withUploadServer(run: (port: number) => Promise<void>): Promise<void> {
  const server = await createDaemonHttpServer({
    token: TOKEN,
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });
  try {
    await run(await listenOnLoopback(server));
  } finally {
    await closeLoopbackServer(server);
  }
}
