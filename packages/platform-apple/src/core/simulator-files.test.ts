import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { copySimulatorFileToHost } from './simulator-files.ts';
import { openSimulatorContainer } from './local-simulator-files.ts';
import {
  createLocalAppleToolProvider,
  type AppleToolProvider,
  withAppleToolProvider,
} from './tool-provider.ts';

test.each(['app', 'data', 'group.com.example.shared'])(
  'local %s container copies preserve bytes and reuse the resolved container',
  async (containerType) => {
    const directory = await mkdtempForTest('simulator-files-');
    const container = path.join(directory, 'container');
    await fs.mkdir(path.join(container, 'Documents'), { recursive: true });
    const bytes = Buffer.from([0, 128, 255]);
    await fs.writeFile(path.join(container, 'Documents', 'file.bin'), bytes);
    const run = vi.fn(async () => ({ stdout: container, stderr: '', exitCode: 0 }));
    const device: DeviceInfo = {
      platform: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      id: directory,
      name: 'Simulator',
      booted: true,
    };
    const request = {
      device,
      bundleId: 'com.example.app',
      containerType,
      sourcePath: 'Documents/file.bin',
      destinationPath: path.join(directory, 'out', 'file.bin'),
      timeoutMs: 1000,
    };
    await withAppleToolProvider(createLocalAppleToolProvider({ simctl: { run } }), async () => {
      await expect(
        copySimulatorFileToHost({ ...request, sourcePath: 'Documents/missing.bin' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      await copySimulatorFileToHost(request);
      await copySimulatorFileToHost(request);
      expect(await fs.readFile(request.destinationPath)).toEqual(bytes);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(
        ['get_app_container', device.id, request.bundleId, containerType],
        expect.objectContaining({ timeoutMs: 1000 }),
      );
      await fs.mkdir(path.join(container, 'tmp'));
      await fs.writeFile(path.join(container, 'tmp', 'missing.bin'), 'unrelated file');
      await expect(
        copySimulatorFileToHost({ ...request, sourcePath: 'Documents/missing.bin' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      expect(run).toHaveBeenCalledTimes(1);
    });
  },
);

test('a replaced app container invalidates its cached path', async () => {
  const directory = await mkdtempForTest('simulator-files-replaced-');
  const oldContainer = path.join(directory, 'old');
  const newContainer = path.join(directory, 'new');
  await fs.mkdir(oldContainer);
  await fs.mkdir(newContainer);
  await fs.writeFile(path.join(oldContainer, 'file.bin'), 'old');
  await fs.writeFile(path.join(newContainer, 'file.bin'), 'new');
  const run = vi
    .fn(async () => ({ stdout: newContainer, stderr: '', exitCode: 0 }))
    .mockResolvedValueOnce({ stdout: oldContainer, stderr: '', exitCode: 0 });
  const device: DeviceInfo = {
    platform: 'apple',
    appleOs: 'ios',
    kind: 'simulator',
    id: directory,
    name: 'Simulator',
    booted: true,
  };
  const request = {
    device,
    bundleId: 'com.example.app',
    containerType: 'data',
    sourcePath: 'file.bin',
    destinationPath: path.join(directory, 'out.bin'),
    timeoutMs: 1000,
  };
  await withAppleToolProvider(createLocalAppleToolProvider({ simctl: { run } }), async () => {
    await copySimulatorFileToHost(request);
    expect(await fs.readFile(request.destinationPath, 'utf8')).toBe('old');
    await fs.rm(oldContainer, { recursive: true });
    await copySimulatorFileToHost(request);
    expect(await fs.readFile(request.destinationPath, 'utf8')).toBe('new');
    expect(run).toHaveBeenCalledTimes(2);
  });
});

test('local inventory and container copies normalize loose host results before reading them', async () => {
  const directory = await mkdtempForTest('simulator-loose-results-');
  await fs.writeFile(path.join(directory, 'file.bin'), 'container bytes');
  const device: DeviceInfo = {
    platform: 'apple',
    appleOs: 'ios',
    kind: 'simulator',
    id: directory,
    name: 'Simulator',
    booted: true,
  };
  const provider = createLocalAppleToolProvider({
    simctl: {
      run: async (args) =>
        ({
          exitCode: 0,
          stdout: Buffer.from(
            args[0] === 'listapps'
              ? JSON.stringify({ 'com.example.app': { CFBundleDisplayName: 'Example' } })
              : directory,
          ),
          stderr: undefined,
        }) as unknown as import('@agent-device/host-kit/command').ExecResult,
    },
  });
  await withAppleToolProvider(provider, async () => {
    const { listIosApps } = await import('./app-resolution.ts');
    expect(await listIosApps(device, 'all')).toEqual([
      { bundleId: 'com.example.app', name: 'Example' },
    ]);
    const destinationPath = path.join(directory, 'copied.bin');
    await copySimulatorFileToHost({
      device,
      bundleId: 'com.example.app',
      containerType: 'data',
      sourcePath: 'file.bin',
      destinationPath,
      timeoutMs: 1000,
    });
    expect(await fs.readFile(destinationPath, 'utf8')).toBe('container bytes');
  });
});

test('an absolute simulator screenshot path does not require an app container lookup', async () => {
  const directory = await mkdtempForTest('simulator-absolute-file-');
  const sourcePath = path.join(directory, 'screenshot.png');
  const destinationPath = path.join(directory, 'output', 'screenshot.png');
  const bytes = Buffer.from([0, 128, 255]);
  await fs.writeFile(sourcePath, bytes);
  const run = vi.fn(async () => {
    throw new Error('container lookup unavailable');
  });
  const device: DeviceInfo = {
    platform: 'apple',
    appleOs: 'ios',
    kind: 'simulator',
    id: directory,
    name: 'Simulator',
    booted: true,
  };
  await withAppleToolProvider(createLocalAppleToolProvider({ simctl: { run } }), async () => {
    await copySimulatorFileToHost({
      device,
      bundleId: 'com.example.app',
      containerType: 'data',
      sourcePath,
      destinationPath,
      timeoutMs: 1000,
    });
  });
  expect(await fs.readFile(destinationPath)).toEqual(bytes);
  expect(run).not.toHaveBeenCalled();
});

test('container copies distinguish the same simulator UDID in different simulator sets', async () => {
  const directory = await mkdtempForTest('simulator-file-set-identity-');
  const sets = [path.join(directory, 'first'), path.join(directory, 'second')];
  for (const [index, setPath] of sets.entries()) {
    await fs.mkdir(path.join(setPath, 'container'), { recursive: true });
    await fs.writeFile(path.join(setPath, 'container', 'file.bin'), `set ${index}`);
  }
  const run = vi.fn(async (args: readonly string[]) => ({
    stdout: path.join(args[1]!, 'container'),
    stderr: '',
    exitCode: 0,
  }));
  await withAppleToolProvider(createLocalAppleToolProvider({ simctl: { run } }), async () => {
    for (const index of [0, 1, 0]) {
      const destinationPath = path.join(directory, `copied-${index}.bin`);
      await copySimulatorFileToHost({
        device: {
          platform: 'apple',
          appleOs: 'ios',
          kind: 'simulator',
          id: directory,
          name: 'Same UDID',
          simulatorSetPath: sets[index],
          booted: true,
        },
        bundleId: 'com.example.app',
        containerType: 'data',
        sourcePath: 'file.bin',
        destinationPath,
        timeoutMs: 1000,
      });
      expect(await fs.readFile(destinationPath, 'utf8')).toBe(`set ${index}`);
    }
  });
  expect(run).toHaveBeenCalledTimes(2);
});

test('copySimulatorFileToHost rejects traversal, directories, and symlink escapes', async () => {
  const dir = await mkdtempForTest('simulator-file-escape-');
  const container = path.join(dir, 'group');
  await fs.mkdir(path.join(container, 'sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'secret.txt'), 'secret');
  await fs.symlink(path.join(dir, 'secret.txt'), path.join(container, 'link.txt'));
  await fs.symlink(dir, path.join(container, 'link-dir'));
  const base = {
    device: {
      platform: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      id: dir,
      name: 'Sim',
      booted: true,
    } as DeviceInfo,
    bundleId: 'com.example.app',
    containerType: 'group.com.example.shared',
    destinationPath: path.join(dir, 'out.txt'),
    timeoutMs: 1000,
  };
  await withAppleToolProvider(
    createLocalAppleToolProvider({
      simctl: { run: async () => ({ stdout: container, stderr: '', exitCode: 0 }) },
    }),
    async () => {
      for (const sourcePath of ['../secret.txt', 'link.txt', 'link-dir/secret.txt', 'sub']) {
        await expect(copySimulatorFileToHost({ ...base, sourcePath })).rejects.toMatchObject({
          code: 'INVALID_ARGS',
        });
      }
      await fs.writeFile(path.join(container, 'inside.txt'), 'inside');
      await fs.symlink(path.join(container, 'inside.txt'), path.join(container, 'inside-link.txt'));
      await expect(
        copySimulatorFileToHost({ ...base, sourcePath: 'inside-link.txt' }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    },
  );
});

test('copySimulatorFileToHost reads from the verified handle when source is swapped with a symlink', async () => {
  const dir = await mkdtempForTest('simulator-file-toctou-');
  const container = path.join(dir, 'group');
  const source = path.join(container, 'file.bin');
  const secret = path.join(dir, 'secret.txt');
  const destinationPath = path.join(dir, 'nested', 'out.bin');
  await fs.mkdir(container, { recursive: true });
  await fs.writeFile(source, 'original');
  await fs.writeFile(secret, 'secret');
  const realMkdir = fs.mkdir.bind(fs);
  let swapped = false;
  const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
    if (!swapped) {
      swapped = true;
      await fs.unlink(source);
      await fs.symlink(secret, source);
    }
    return await realMkdir(...args);
  });
  try {
    await withAppleToolProvider(
      createLocalAppleToolProvider({
        simctl: { run: async () => ({ stdout: container, stderr: '', exitCode: 0 }) },
      }),
      async () => {
        await copySimulatorFileToHost({
          device: {
            platform: 'apple',
            appleOs: 'ios',
            kind: 'simulator',
            id: dir,
            name: 'Sim',
            booted: true,
          },
          bundleId: 'com.example.app',
          containerType: 'group.com.example.shared',
          sourcePath: 'file.bin',
          destinationPath,
          timeoutMs: 1000,
        });
      },
    );
    expect(swapped).toBe(true);
    expect(await fs.readFile(destinationPath, 'utf8')).toBe('original');
  } finally {
    mkdirSpy.mockRestore();
  }
});

test.each(['groups', 'group.', 'group.com.example..bad', 'com.example.app'])(
  'simulator container operations reject invalid containerType %s',
  async (containerType) => {
    const run = vi.fn(async () => ({ stdout: '/tmp/unused', stderr: '', exitCode: 0 }));
    const device: DeviceInfo = {
      platform: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      id: 'sim-invalid-container',
      name: 'Sim',
      booted: true,
    };
    const { resolveAppleToolProvider } = await import('./tool-provider.ts');
    await withAppleToolProvider(createLocalAppleToolProvider({ simctl: { run } }), async () => {
      await expect(
        copySimulatorFileToHost({
          device,
          bundleId: 'com.example.app',
          containerType,
          sourcePath: 'file.bin',
          destinationPath: '/tmp/out.bin',
          timeoutMs: 1000,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      await expect(
        openSimulatorContainer(resolveAppleToolProvider().simctl, {
          device,
          bundleId: 'com.example.app',
          containerType,
          timeoutMs: 1000,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
      expect(run).not.toHaveBeenCalled();
    });
  },
);

type CopyToHost = AppleToolProvider['simulatorFiles']['copyToHost'];

/** Pulls through a provider whose transport is `copyToHost`, onto a file that already exists. */
async function pullOntoExistingFile(copyToHost: CopyToHost, signal?: AbortSignal) {
  const directory = await mkdtempForTest('simulator-files-existing-');
  const target = path.join(directory, 'target.bin');
  const destinationPath = path.join(directory, 'link.bin');
  await fs.writeFile(target, 'previous');
  await fs.chmod(target, 0o640);
  await fs.symlink(target, destinationPath);
  const staged: string[] = [];
  const local = createLocalAppleToolProvider();
  const provider = {
    ...local,
    simulatorFiles: {
      ...local.simulatorFiles,
      copyToHost: async (request: Parameters<CopyToHost>[0]) => {
        staged.push(request.destinationPath);
        expect((await fs.stat(path.dirname(request.destinationPath))).mode & 0o777).toBe(0o700);
        await copyToHost(request);
      },
    },
  };
  const failure = await withAppleToolProvider(provider, async () => {
    await copySimulatorFileToHost({
      device: { platform: 'apple', kind: 'simulator', id: directory, name: 'Simulator' },
      bundleId: 'com.example.app',
      containerType: 'data',
      sourcePath: 'state.bin',
      destinationPath,
      timeoutMs: 1000,
      signal,
    });
  }).catch((error: unknown) => error);
  expect(staged).toHaveLength(1);
  await expect(fs.stat(path.dirname(staged[0]!))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await fs.lstat(destinationPath)).isSymbolicLink()).toBe(true);
  expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
  return { failure, contents: await fs.readFile(target, 'utf8') };
}

test.skipIf(process.platform === 'win32')(
  'a failed or cancelled provider copy leaves an existing destination as it was',
  async () => {
    const lost = new Error('transport lost');
    const failed = await pullOntoExistingFile(async (request) => {
      await fs.writeFile(request.destinationPath, 'part');
      await fs.rm(request.destinationPath);
      throw lost;
    });
    expect(failed).toEqual({ failure: lost, contents: 'previous' });

    const controller = new AbortController();
    const reason = new Error('pull cancelled');
    const cancelled = await pullOntoExistingFile(async (request) => {
      await fs.writeFile(request.destinationPath, 'complete');
      controller.abort(reason);
    }, controller.signal);
    expect(cancelled).toEqual({ failure: reason, contents: 'previous' });
  },
);

test.skipIf(process.platform === 'win32')(
  'a cancel while the destination directory is prepared leaves an existing destination as it was',
  async () => {
    const controller = new AbortController();
    const reason = new Error('pull cancelled');
    const mkdir = fs.mkdir.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    const held = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      // The copy opens the staged file first, so this is the last step before it opens the destination.
      if (openSpy.mock.calls.length > 0) {
        held.resolve();
        await released.promise;
      }
      return await mkdir(...args);
    });
    try {
      const pull = pullOntoExistingFile(async (request) => {
        await fs.writeFile(request.destinationPath, 'complete');
        openSpy.mockClear();
      }, controller.signal);
      await held.promise;
      controller.abort(reason);
      released.resolve();
      expect(await pull).toEqual({ failure: reason, contents: 'previous' });
    } finally {
      mkdirSpy.mockRestore();
      openSpy.mockRestore();
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'a completed provider copy keeps the destination link and mode',
  async () => {
    const pulled = await pullOntoExistingFile(async (request) => {
      await fs.writeFile(request.destinationPath, 'pulled', { mode: 0o600 });
    });
    expect(pulled).toEqual({ failure: undefined, contents: 'pulled' });
  },
);
