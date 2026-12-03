import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import * as storageAdmission from '@agent-device/provision-kit/install-source-network';
import { mkdtempForTest } from '@agent-device/test-kit';
import { uploadRevylArtifact } from './artifact-upload.ts';

afterEach(() => vi.restoreAllMocks());

async function buildFile() {
  const filePath = path.join(await mkdtempForTest('revyl-upload-'), 'app.apk');
  await fs.writeFile(filePath, 'apk-bytes');
  return { filePath, size: 9 };
}

/** Stands in for the HTTPS request: it records its arguments and answers with `statusCode`. */
function stubHttps(statusCode: number) {
  return vi.spyOn(https, 'request').mockImplementation(
    ((_url: URL, _options: https.RequestOptions, callback: (response: Readable) => void) =>
      new Writable({
        write: (_chunk, _encoding, done) => done(),
        final: (done) => {
          callback(Object.assign(Readable.from([]), { statusCode }));
          done();
        },
      })) as unknown as typeof https.request,
  );
}

const upload = async (url: string) =>
  uploadRevylArtifact(url, await buildFile(), 'application/vnd.android.package-archive');

test.each([
  'https://127.0.0.1/put',
  'https://169.254.169.254/put',
  'https://10.0.0.5/put',
  'https://localhost/put',
  'http://8.8.8.8/put',
])('refuses %s before reading the build', async (url) => {
  const request = stubHttps(200);
  const file = { filePath: '/nonexistent/build.apk', size: 9 };
  await expect(uploadRevylArtifact(url, file, 'x')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_destination_refused' },
  });
  assert.equal(request.mock.calls.length, 0);
});

test('connects to the approved address, not a fresh resolution of the host', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  const request = stubHttps(200);
  await upload('https://storage.test/put');
  const [url, options] = request.mock.calls[0]!;
  assert.equal((url as URL).hostname, 'storage.test');
  assert.equal(options!.method, 'PUT');
  assert.equal(new Headers(options!.headers as HeadersInit).has('authorization'), false);
  const dialed: unknown[] = [];
  options!.lookup!('storage.test', {}, (...args: unknown[]) => dialed.push(args));
  options!.lookup!('storage.test', { all: true }, (...args: unknown[]) => dialed.push(args));
  assert.deepEqual(dialed, [
    [null, '203.0.113.1', 4],
    [null, [{ address: '203.0.113.1', family: 4 }]],
  ]);
});

test('an unanswered upload is unreachable', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  vi.spyOn(https, 'request').mockImplementation(
    (() =>
      new Writable({
        write: (_chunk, _encoding, done) => done(new Error('connect refused')),
      })) as unknown as typeof https.request,
  );
  await expect(upload('https://storage.test/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_unreachable' },
  });
});

test.each([403, 302])('a %s answer is rejected, not followed', async (status) => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  stubHttps(status);
  await expect(upload('https://storage.test/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_rejected', status },
  });
});

test('an early 200 does not hide a build stream that fails after the answer', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  vi.spyOn(https, 'request').mockImplementation(((
    _url: URL,
    _options: https.RequestOptions,
    callback: (response: Readable) => void,
  ) => {
    queueMicrotask(() => callback(Object.assign(Readable.from([]), { statusCode: 200 })));
    return new Writable({
      write: (_chunk, _encoding, done) => setImmediate(() => done(new Error('connection reset'))),
    });
  }) as unknown as typeof https.request);
  await expect(upload('https://storage.test/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_unreachable' },
  });
});

test('a 403 answer survives a connection reset before the body finishes', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  vi.spyOn(https, 'request').mockImplementation(((
    _url: URL,
    _options: https.RequestOptions,
    callback: (response: Readable) => void,
  ) => {
    queueMicrotask(() => callback(Object.assign(Readable.from([]), { statusCode: 403 })));
    return new Writable({
      write: (_chunk, _encoding, done) => setImmediate(() => done(new Error('connection reset'))),
    });
  }) as unknown as typeof https.request);
  await expect(upload('https://storage.test/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_rejected', status: 403 },
  });
});

test('a request error after the body is sent fails the upload', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  vi.spyOn(https, 'request').mockImplementation((() => {
    const request: Writable = new Writable({
      write: (_chunk, _encoding, done) => done(),
      final: (done) => {
        done();
        setTimeout(() => request.emit('error', new Error('socket hang up')), 20);
      },
    });
    return request;
  }) as unknown as typeof https.request);
  await expect(upload('https://storage.test/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_unreachable' },
  });
});

/** Records the body bytes and answers 200 once the body ends. */
function recordBody() {
  const sent: Buffer[] = [];
  const request = vi.spyOn(https, 'request').mockImplementation(
    ((_url: URL, _options: https.RequestOptions, callback: (response: Readable) => void) =>
      new Writable({
        write: (chunk: Buffer, _encoding, done) => {
          sent.push(chunk);
          done();
        },
        final: (done) => {
          callback(Object.assign(Readable.from([]), { statusCode: 200 }));
          done();
        },
      })) as unknown as typeof https.request,
  );
  return { request, body: () => Buffer.concat(sent).toString() };
}

test('a build that grew after its stat sends only the stat-ed bytes', async () => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  const { body } = recordBody();
  const { filePath } = await buildFile();
  await uploadRevylArtifact('https://storage.test/put', { filePath, size: 5 }, 'x');
  assert.equal(body(), 'apk-b');
});

test.each([20, 0])('a build shorter than its stat-ed %s bytes is unreachable', async (size) => {
  vi.spyOn(storageAdmission, 'approveDownloadSourceUrl').mockResolvedValue({
    address: '203.0.113.1',
    family: 4,
  });
  const { request } = recordBody();
  const { filePath } = await buildFile();
  await expect(
    uploadRevylArtifact('https://storage.test/put', { filePath, size }, 'x'),
  ).rejects.toMatchObject({ details: { reason: 'revyl_upload_unreachable' } });
  if (size === 0) assert.equal(request.mock.calls.length, 0);
});
