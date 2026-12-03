import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '@agent-device/test-kit';
import { uploadRevylArtifact } from './artifact-upload.ts';

async function buildFile() {
  const filePath = path.join(await mkdtempForTest('revyl-upload-'), 'app.apk');
  await fs.writeFile(filePath, 'apk-bytes');
  return { filePath, size: 9 };
}

const upload = async (fetchImpl: typeof fetch, url: string) =>
  uploadRevylArtifact(fetchImpl, url, await buildFile(), 'application/vnd.android.package-archive');

test.each([
  'https://127.0.0.1/put',
  'https://169.254.169.254/put',
  'https://10.0.0.5/put',
  'https://localhost/put',
  'http://8.8.8.8/put',
])('refuses %s before reading the build', async (url) => {
  const fetchImpl = vi.fn<typeof fetch>();
  const file = { filePath: '/nonexistent/build.apk', size: 9 };
  await expect(uploadRevylArtifact(fetchImpl, url, file, 'x')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_destination_refused' },
  });
  assert.equal(fetchImpl.mock.calls.length, 0);
});

test('uploads to a public HTTPS address with no redirect and no Authorization header', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  await upload(fetchImpl, 'https://8.8.8.8/put');
  const init = fetchImpl.mock.calls[0]![1]!;
  assert.equal(init.method, 'PUT');
  assert.equal(init.redirect, 'error');
  assert.equal(new Headers(init.headers).has('authorization'), false);
});

test('a redirect from storage is unreachable, not followed', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    throw new TypeError('fetch failed');
  });
  await expect(upload(fetchImpl, 'https://8.8.8.8/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_unreachable' },
  });
});

test('a non-2xx answer surfaces its status', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }));
  await expect(upload(fetchImpl, 'https://8.8.8.8/put')).rejects.toMatchObject({
    details: { reason: 'revyl_upload_rejected', status: 403 },
  });
});
