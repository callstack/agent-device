import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { prepareRemoteRequestArtifacts, requestUploadsArtifacts } from '../daemon-artifacts.ts';

const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]);

async function prepareMediaAdd(file: string, content: Buffer | undefined, typedPath = file) {
  const cwd = mkdtempForTestSync('agent-device-remote-media-');
  if (content) fs.writeFileSync(path.join(cwd, file), content);
  const uploads: Buffer[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.url?.endsWith('/preflight')) {
      res.writeHead(404).end();
      return;
    }
    uploads.push(Buffer.concat(chunks));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uploadId: 'photo-upload' }));
  });
  const { baseUrl } = await listen(server);
  try {
    const prepared = await prepareRemoteRequestArtifacts(
      { command: 'media', session: 'media', positionals: ['add', typedPath], meta: { cwd } },
      { baseUrl, token: 'secret' },
      new AbortController().signal,
      createTestHostEnvironment({ env: { HOME: cwd } }),
    ).catch((error: unknown) => ({ error }));
    return { prepared, uploads };
  } finally {
    await closeLoopbackServer(server);
  }
}

async function listen(server: http.Server): Promise<{ baseUrl: string }> {
  const port = await listenOnLoopback(server);
  return { baseUrl: `http://127.0.0.1:${port}` };
}

test('media add uploads the photo for a remote daemon', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const { prepared, uploads } = await prepareMediaAdd('./receipt.png', PHOTO);

  expect(prepared).toMatchObject({
    positionals: ['add', './receipt.png'],
    uploadedArtifactId: 'photo-upload',
  });
  expect(uploads).toEqual([PHOTO]);
  expect(requestUploadsArtifacts({ command: 'media' })).toBe(true);
});

test('media add finds a photo in the home directory for a remote daemon', async (context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const { uploads } = await prepareMediaAdd('receipt.png', PHOTO, '~/receipt.png');

  expect(uploads).toEqual([PHOTO]);
});

test.for([
  ['a missing file', undefined, 'Photo not found'],
  ['a file that is not a photo', Buffer.from('hello'), 'Not a JPEG or PNG photo'],
] as const)('media add uploads nothing for %s', async ([_label, content, message], context) => {
  if (await skipWhenLoopbackUnavailable(context)) return;
  const { prepared, uploads } = await prepareMediaAdd('receipt.png', content);

  expect(prepared).toMatchObject({
    error: { code: 'INVALID_ARGS', message: expect.stringContaining(message) },
  });
  expect(uploads).toEqual([]);
});
