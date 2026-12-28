import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { limrunHarPath, networkDownload, writeCaptureRecord } from './network-har.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

afterEach(() => vi.restoreAllMocks());

function capturing(harDir: string) {
  return {
    phase: 'capturing',
    harPath: limrunHarPath(harDir, 'lease-1'),
    capture: {
      entries: () => [],
      failures: async () => ({ count: 0, truncated: 0 }),
      close: () => {},
    },
  } as const;
}

test('a write that fails midway leaves the last whole HAR and no partial file', async () => {
  const harDir = mkdtempForTestSync('limrun-har-');
  const capture = capturing(harDir);
  await writeCaptureRecord(capture);
  const whole = fs.readFileSync(capture.harPath, 'utf8');
  vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file, data) => {
    fs.writeFileSync(file as string, String(data).slice(0, 20));
    throw new Error('ENOSPC: no space left on device');
  });

  expect(await writeCaptureRecord(capture)).toEqual({
    phase: 'unavailable',
    reason: 'har-write-failed',
    message: 'ENOSPC: no space left on device',
  });

  expect(fs.readdirSync(harDir)).toEqual(['lease-1.har']);
  expect(fs.readFileSync(capture.harPath, 'utf8')).toBe(whole);
});

test('a download whose budget ended writes nothing', async () => {
  const harDir = mkdtempForTestSync('limrun-har-');
  const destination = path.join(harDir, 'download.har');
  const download = networkDownload(await writeCaptureRecord(capturing(harDir)));

  await expect(
    download?.write(destination, AbortSignal.abort(new Error('too slow'))),
  ).rejects.toThrow();

  expect(download?.fileName).not.toContain('lease-1');
  expect(fs.existsSync(destination)).toBe(false);
});

test('a capture that was not written has no download', () => {
  expect(networkDownload({ phase: 'unavailable', reason: 'har-write-failed' })).toBeUndefined();
});
