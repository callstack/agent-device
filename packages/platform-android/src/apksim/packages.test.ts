import path from 'node:path';
import { promises as fs } from 'node:fs';
import { expect, test } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { buildStoredZipArchive } from '../manifest.fixtures.ts';
import { parsePackageList, prepareNativeLibraries, resolvePackage, stageApk } from './packages.ts';

test.each([
  ['arm64', 'arm64-v8a'],
  ['x86_64', 'x86_64'],
] as const)('publishes only %s libraries into an empty install', async (arch, abi) => {
  const root = await mkdtempForTest('ad-apksim-');
  const dir = path.join(root, 'data/app/dev.example-id');
  const libs = path.join(dir, 'lib', arch);
  const signal = new AbortController().signal;
  try {
    await fs.mkdir(libs, { recursive: true });
    const apk = path.join(dir, 'base.apk');
    await fs.writeFile(
      apk,
      buildStoredZipArchive(
        new Map([
          ['AndroidManifest.xml', Buffer.from('<manifest package="dev.example"/>')],
          ['lib/arm64-v8a/libapp.so', Buffer.from('arm64-v8a')],
          ['lib/x86_64/libapp.so', Buffer.from('x86_64')],
          ['lib/' + abi + '/nested/file.so', Buffer.from('nested')],
        ]),
      ),
    );
    expect(await resolvePackage(apk, signal)).toBe('dev.example');
    await prepareNativeLibraries(root, 'dev.example', arch, signal);
    expect(await fs.readdir(libs)).toEqual(['libapp.so']);
    expect(await fs.readFile(path.join(libs, 'libapp.so'), 'utf8')).toBe(abi);
    await fs.writeFile(path.join(libs, 'libapp.so'), 'existing');
    await prepareNativeLibraries(root, 'dev.example', arch, signal);
    expect(await fs.readFile(path.join(libs, 'libapp.so'), 'utf8')).toBe('existing');
    await fs.mkdir(path.join(root, 'data/app/dev.example-second'));
    await expect(prepareNativeLibraries(root, 'dev.example', arch, signal)).rejects.toMatchObject({
      code: 'AMBIGUOUS_MATCH',
    });
    await expect(prepareNativeLibraries(root, 'dev.other', arch, signal)).rejects.toMatchObject({
      code: 'APP_NOT_INSTALLED',
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('package inventory preserves labels and rejects malformed rows', () => {
  expect(parsePackageList('[{"packageName":"a.b","label":"A"},{"packageName":"c.d"}]')).toEqual([
    { id: 'a.b', name: 'A' },
    { id: 'c.d', name: 'c.d' },
  ]);
  for (const json of ['{', '{}', '[null]', '[1]', '[{}]', '[{"packageName":1}]'])
    expect(() => parsePackageList(json)).toThrow();
});

test('staging refuses URLs and missing local APKs', async () => {
  const signal = new AbortController().signal;
  await expect(stageApk('https://example.com/app.apk', signal)).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  const dir = await mkdtempForTest('ad-missing-');
  await expect(stageApk(path.join(dir, 'missing.apk'), signal)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});

test.skipIf(process.platform === 'win32')(
  'rejects a linked data directory before listing installs',
  async ({ onTestFinished }) => {
    const root = await mkdtempForTest('ad-apksim-');
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'other/app'), { recursive: true });
    await fs.symlink('other', path.join(root, 'data'));
    await expect(
      prepareNativeLibraries(root, 'dev.example', 'arm64', new AbortController().signal),
    ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  },
);
