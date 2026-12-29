import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { limrunHarPath, networkDownload, writeCaptureRecord } from './network-har.ts';
import { harEntry } from './network-dump.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

afterEach(() => vi.restoreAllMocks());

function capturing(harDir: string, entries: ReturnType<typeof harEntry>[] = []) {
  return {
    phase: 'capturing',
    harPath: limrunHarPath(harDir, 'lease-1'),
    capture: {
      entries: () => entries,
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
  ).rejects.toMatchObject({ name: 'AbortError' });

  expect(download?.fileName).not.toContain('lease-1');
  expect(fs.existsSync(destination)).toBe(false);
});

test('a download keeps 8,192 characters of a body that the HAR on the host keeps whole', async () => {
  const harDir = mkdtempForTestSync('limrun-har-');
  const destination = path.join(harDir, 'download.har');
  const { response } = harEntry(1);
  const text = 'a '.repeat(10_000);
  const entry = harEntry(1, { response: { ...response, content: { ...response.content, text } } });
  const capture = await writeCaptureRecord(capturing(harDir, [entry]));

  await networkDownload(capture)?.write(destination, new AbortController().signal);

  const bodyIn = (file: string) =>
    JSON.parse(fs.readFileSync(file, 'utf8')).log.entries[0].response.content.text;
  expect(bodyIn(limrunHarPath(harDir, 'lease-1'))).toBe(text);
  expect(bodyIn(destination)).toBe(`${text.slice(0, 8_192)}...<truncated>`);
});

test('a HAR that does not parse is refused without quoting it', async () => {
  const harDir = mkdtempForTestSync('limrun-har-');
  const capture = await writeCaptureRecord(capturing(harDir));
  fs.writeFileSync(limrunHarPath(harDir, 'lease-1'), '{"password": hunter2}');

  await expect(
    networkDownload(capture)?.write(
      path.join(harDir, 'download.har'),
      new AbortController().signal,
    ),
  ).rejects.toThrow(/^The HAR on the daemon host does not parse$/);
});

test('a capture that was not written has no download', () => {
  expect(networkDownload({ phase: 'unavailable', reason: 'har-write-failed' })).toBeUndefined();
});
