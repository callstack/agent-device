import path from 'node:path';
import { promises as fs } from 'node:fs';
import { expect, test } from 'vitest';
import { withCommandHost } from '@agent-device/host-kit/command';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { resolveAndroidCli } from './android-cli.ts';

async function install(root: string, directory: string, properties?: string) {
  const bin = path.join(root, directory);
  await fs.mkdir(bin, { recursive: true });
  if (properties) await fs.writeFile(path.join(bin, 'source.properties'), properties);
  const executable = path.join(bin, 'android');
  await fs.writeFile(executable, '', { mode: 0o755 });
  return executable;
}

async function resolveFrom(...directories: string[]) {
  return await withCommandHost(
    {
      host: createTestHostEnvironment({ env: { PATH: directories.join(path.delimiter) } }),
      requestEnv: undefined,
    },
    resolveAndroidCli,
  );
}

test.skipIf(process.platform === 'win32')(
  'passes over the deprecated SDK Tools command and links to it',
  async ({ onTestFinished }) => {
    const root = await mkdtempForTest('ad-android-cli-');
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const tools = await install(root, 'sdk/tools', 'Pkg.Revision=26.1.1\r\nPkg.Path=tools\r\n');
    const cli = await install(root, 'bin');
    const links = path.join(root, 'links');
    await fs.mkdir(links);
    await fs.symlink(tools, path.join(links, 'android'));

    expect(await resolveFrom(path.dirname(tools), links, path.dirname(cli))).toBe(cli);
    await expect(resolveFrom(path.dirname(tools))).rejects.toMatchObject({
      code: 'TOOL_MISSING',
      details: { hint: expect.stringContaining(tools) },
    });
    await expect(resolveFrom(root)).rejects.toMatchObject({ code: 'TOOL_MISSING' });
  },
);

test.skipIf(process.platform === 'win32')(
  'keeps a command that ships beside another SDK package manifest',
  async ({ onTestFinished }) => {
    const root = await mkdtempForTest('ad-android-cli-');
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const cli = await install(root, 'cli', 'Pkg.Path=cmdline-tools;21.0\n');
    expect(await resolveFrom(path.dirname(cli))).toBe(cli);
  },
);
