import { onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeTarFixture, writeZipFixture } from '@agent-device/host-kit/archive-fixtures';
import { AppError } from '@agent-device/kernel/errors';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
import { prepareIosInstallArtifact, readIosInstallBundleId } from '../install-artifact.ts';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';

test.each(['app', 'tar.gz', 'ipa', 'zip'])(
  'reads the installed .%s identity without Apple tools',
  async (extension) => {
    const root = await mkdtempForTest('installed-ios-');
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const app = path.join(root, 'Demo.' + extension);
    const name = 'Demo.app/Info.plist';
    const data = await fs.readFile(new URL('./fixtures/info-xml.plist', import.meta.url), 'utf8');
    if (extension === 'app') {
      await fs.mkdir(app);
      await fs.copyFile(
        new URL('./fixtures/info-binary.plist', import.meta.url),
        path.join(app, 'Info.plist'),
      );
    } else if (extension === 'ipa' || extension === 'zip') {
      await writeZipFixture(app, [
        { name: 'Payload/' + name, mode: 0o100644, data },
        { name: 'Payload/Demo.app/assets.zip', mode: 0o100644, data: 'asset' },
        { name: 'Payload/Demo.app/Demo', mode: 0o100755, data: 'binary' },
      ]);
    } else {
      await writeTarFixture(app, [{ header: { name }, data }]);
      await fs.writeFile(app, gzipSync(await fs.readFile(app)));
    }
    let extractedFiles: string[] = [];
    const runCommand = vi.fn(async (_command: string, args: readonly string[]) => {
      extractedFiles = await fs.readdir(path.dirname(args.at(-1)!));
      return { exitCode: 1, stdout: '', stderr: 'no plutil' };
    });
    await withAppleToolProvider(createLocalAppleToolProvider({ runCommand }), async () => {
      assert.equal(await readIosInstallBundleId(app), 'com.example.app');
      if (extension === 'zip') {
        const archive = path.join(root, 'archive');
        await fs.rename(app, archive);
        await fs.symlink(archive, app);
        assert.equal(await readIosInstallBundleId(app), 'com.example.app');
      }
    });
    if (extension === 'zip' || extension === 'ipa') {
      assert.ok(runCommand.mock.calls.length);
      assert.deepEqual(extractedFiles, ['Info.plist']);
    }
  },
);

test('reads an app inside a tar archive wrapped in a ZIP', async () => {
  const root = await mkdtempForTest('installed-ios-nested-');
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const tar = path.join(root, 'Demo.tar');
  const zip = path.join(root, 'Demo.zip');
  const data = await fs.readFile(new URL('./fixtures/info-xml.plist', import.meta.url), 'utf8');
  await writeTarFixture(tar, [{ header: { name: 'Demo.app/Info.plist' }, data }]);
  await writeZipFixture(zip, [
    { name: 'Demo.tar', mode: 0o100644, data: await fs.readFile(tar, 'utf8') },
  ]);
  assert.equal(await readIosInstallBundleId(zip), 'com.example.app');
});

test('a large sibling plist does not hide the selected IPA identity', async () => {
  const root = await mkdtempForTest('installed-ios-sibling-');
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const ipa = path.join(root, 'Demo.ipa');
  const data = await fs.readFile(new URL('./fixtures/info-xml.plist', import.meta.url), 'utf8');
  await writeZipFixture(ipa, [
    { name: 'Payload/Demo.app/Info.plist', mode: 0o100644, data },
    { name: 'Payload/Other.app/Info.plist', mode: 0o100644, data: 'x'.repeat(1024 * 1024 + 1) },
  ]);
  assert.equal(await readIosInstallBundleId(ipa, 'com.example.app'), 'com.example.app');
});

test('rejects an oversized plist before reading its install identity', async () => {
  const root = await mkdtempForTest('installed-ios-limit-');
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'Demo.app');
  await fs.mkdir(app);
  await fs.writeFile(path.join(app, 'Info.plist'), Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(readIosInstallBundleId(app), { code: 'INVALID_ARGS' });
});

test('rejects an archive link for an install identity', async () => {
  const root = await mkdtempForTest('installed-ios-links-');
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const archive = path.join(root, 'Demo.zip');
  await writeZipFixture(archive, [
    { name: 'Demo.app/Info.plist', mode: 0o120777, data: '../outside' },
  ]);
  await assert.rejects(readIosInstallBundleId(archive), { code: 'INVALID_ARGS' });
});

/**
 * An IPA whose `Payload` holds more than one `.app` is legal on disk and ambiguous for the
 * installer: `appIdentifierHint` is how the caller breaks the tie. The hint matches a bundle by
 * name first and by bundle id only when it is dotted, so these cases run the real extraction over
 * real multi-payload IPAs and pin name/id resolution plus the unmatched-hint and no-hint errors.
 * (Two bundles whose names differ only by case, which would make the hint itself ambiguous, cannot
 * be built on a case-insensitive host filesystem and stay unpinned.)
 */
test('prepareIosInstallArtifact resolves a multi-payload IPA by a bundle-name hint', async () => {
  await withMultiPayloadIpa([{ name: 'Alpha' }, { name: 'Beta' }], async (ipaPath) => {
    assert.equal(await readIosInstallBundleId(ipaPath, 'beta'), 'com.example.beta');
    const prepared = await prepareIosInstallArtifact(
      { kind: 'path', path: ipaPath },
      { environment: process.env, appIdentifierHint: 'beta' },
    );
    try {
      assert.equal(path.basename(prepared.installablePath), 'Beta.app');
      assert.equal(prepared.bundleId, 'com.example.beta');
      assert.equal(prepared.appName, 'Beta');
    } finally {
      await prepared.cleanup();
    }
  });
});

test('prepareIosInstallArtifact resolves a multi-payload IPA by a dotted bundle-id hint', async () => {
  await withMultiPayloadIpa([{ name: 'Alpha' }, { name: 'Beta' }], async (ipaPath) => {
    const prepared = await prepareIosInstallArtifact(
      { kind: 'path', path: ipaPath },
      { environment: process.env, appIdentifierHint: 'COM.Example.Alpha' },
    );
    try {
      assert.equal(path.basename(prepared.installablePath), 'Alpha.app');
      assert.equal(prepared.bundleId, 'com.example.alpha');
    } finally {
      await prepared.cleanup();
    }
  });
});

test('prepareIosInstallArtifact lists the available bundles when a dotted hint matches none', async () => {
  // A hint that names neither a payload directory nor a bundle id cannot resolve, and the error
  // has to enumerate what *is* available so the caller can pick one. (The ambiguous-name throw
  // above this branch needs two payloads whose names differ only by case, which a case-insensitive
  // host filesystem cannot hold.)
  await withMultiPayloadIpa([{ name: 'Alpha' }, { name: 'Beta' }], async (ipaPath) => {
    await assert.rejects(
      async () =>
        await prepareIosInstallArtifact(
          { kind: 'path', path: ipaPath },
          { environment: process.env, appIdentifierHint: 'com.example.gamma' },
        ),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        /none matched "com\.example\.gamma"/.test(error.message) &&
        error.message.includes('Alpha.app (com.example.alpha)') &&
        error.message.includes('Beta.app (com.example.beta)'),
    );
  });
});

test('prepareIosInstallArtifact lists the available bundles when a hint-free multi-payload IPA fails', async () => {
  await withMultiPayloadIpa([{ name: 'Alpha' }, { name: 'Beta' }], async (ipaPath) => {
    await assert.rejects(
      async () =>
        await prepareIosInstallArtifact(
          { kind: 'path', path: ipaPath },
          { environment: process.env },
        ),
      /Pass an app identifier or bundle name matching one of: Alpha\.app \(com\.example\.alpha\), Beta\.app \(com\.example\.beta\)/,
    );
  });
});

test('prepareIosInstallArtifact keeps a non-dotted hint a name-only match', async () => {
  // The bundle-id rule is reserved for dotted hints, so a plain word never resolves a bundle whose
  // id is an undotted slug; only its directory name can. Otherwise two bundles could silently
  // collide on a fragment of one id.
  await withMultiPayloadIpa(
    [{ name: 'Alpha' }, { name: 'Beta', bundleId: 'beta-app' }],
    async (ipaPath) => {
      await assert.rejects(
        async () =>
          await prepareIosInstallArtifact(
            { kind: 'path', path: ipaPath },
            { environment: process.env, appIdentifierHint: 'beta-app' },
          ),
        /none matched "beta-app"/,
      );
    },
  );
});

type PayloadBundleFixture = { name: string; bundleId?: string };

const ZIP_DIR_MODE = 0o040000 | 0o755;
const ZIP_FILE_MODE = 0o100644;

/**
 * Builds a real zip-format IPA carrying the given `Payload/*.app` bundles and runs `run` against
 * it, written through host-kit's own zip fixture so the test needs no `zip` binary on the host.
 * Info.plist reads go through a fake tool provider keyed by the bundle's own directory, so
 * each payload reports an identity of its own without plist tooling on the host.
 */
async function withMultiPayloadIpa(
  bundles: PayloadBundleFixture[],
  run: (ipaPath: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtempForTest('agent-device-ios-multi-payload-');
  const ipaPath = path.join(root, 'multi.ipa');
  await writeZipFixture(ipaPath, [
    { name: 'Payload/', mode: ZIP_DIR_MODE },
    ...bundles.map(({ name }) => ({
      name: `Payload/${name}.app/Info.plist`,
      mode: ZIP_FILE_MODE,
      data: '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>',
    })),
  ]);

  const provider = createLocalAppleToolProvider({
    plist: {
      readJson: async (plistPath) => {
        const appName = path.basename(path.dirname(plistPath)).replace(/\.app$/i, '');
        const bundle = bundles.find((candidate) => candidate.name === appName);
        return bundle
          ? {
              CFBundleIdentifier: bundle.bundleId ?? `com.example.${appName.toLowerCase()}`,
              CFBundleDisplayName: appName,
            }
          : null;
      },
    },
  });
  try {
    await withAppleToolProvider(provider, async () => await run(ipaPath));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
