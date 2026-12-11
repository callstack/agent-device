import {
  bindTestCommandHost,
  installFakeManagedAgentBrowser,
  withNodeRuntime,
  writeFakeManagedAgentBrowserPackage,
} from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import {
  doctorManagedAgentBrowser,
  getManagedAgentBrowserStatus,
  runManagedAgentBrowser,
  setupManagedAgentBrowser,
} from './agent-browser-tool.ts';
import { mkdtempForTestSync, writeFakeNpmCliScript } from './__tests__/test-utils.ts';
import { createWebHostStub, realHostMachineFacts } from './toolbox.fixtures.ts';
import { AppError } from '@agent-device/kernel/errors';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';

bindTestCommandHost();

type SpawnedCommand = { cmd: string; args: readonly string[] };

test('managed agent-browser reports actionable guidance when install is missing', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-tool-');
  try {
    await assert.rejects(
      () =>
        runManagedAgentBrowser(['doctor'], {
          toolbox: createWebHostStub({ stateDir }).toolbox,
          stateDir,
          timeoutMs: 1_000,
        }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'TOOL_MISSING' &&
        error.details?.installDir === path.join(stateDir, 'tools', 'agent-browser', '0.39.0') &&
        error.details?.hint === expectedMissingInstallHint(),
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// The `node_modules/.bin` shim is a `.cmd` on Windows, which `child_process.spawn`
// rejects with EINVAL unless a shell is used (CVE-2024-27980 hardening). The
// fixture writes that shim, so this proves it exists and is still not the
// spawned command — including from an install path containing spaces.
test('managed agent-browser runs its JS entry with the current Node runtime, not the shim', async () => {
  const stateDir = mkdtempForTestSync('agent device web tool ');
  try {
    const install = installFakeManagedAgentBrowser(stateDir);
    const spawned: SpawnedCommand[] = [];

    await withCommandExecutorOverride(
      async (cmd, args) => {
        spawned.push({ cmd, args });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async () =>
        await runManagedAgentBrowser(['snapshot', '--json'], {
          toolbox: createWebHostStub({ stateDir }).toolbox,
          stateDir,
          timeoutMs: 1_000,
        }),
    );

    assert.ok(stateDir.includes(' '), 'the fixture must exercise a path containing spaces');
    assert.ok(fs.existsSync(install.binaryPath), 'the shim npm links must exist');
    assert.deepEqual(spawned, [
      { cmd: process.execPath, args: [install.entryScript, 'snapshot', '--json'] },
    ]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('managed agent-browser passes the managed runtime home and socket dir to the backend', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-tool-');
  try {
    const install = installFakeManagedAgentBrowser(stateDir);
    let env: NodeJS.ProcessEnv | undefined;
    // The plugin asks its own host to run the entry; the stub records that and hands the answer
    // back through the command host this suite answers on.
    const stub = createWebHostStub({ stateDir });

    await withCommandExecutorOverride(
      async (_cmd, _args, options) => {
        env = options.env;
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async () =>
        await runManagedAgentBrowser(['doctor'], {
          toolbox: stub.toolbox,
          stateDir,
          timeoutMs: 1_000,
        }),
    );

    assert.equal(env?.HOME, install.runtimeHomeDir);
    assert.equal(env?.AGENT_BROWSER_SOCKET_DIR, install.socketDir);
    assert.equal(env?.AGENT_BROWSER_IDLE_TIMEOUT_MS, '300000');
    assert.match(env?.AGENT_BROWSER_ARGS ?? '', /^--agent-device-managed-web=[a-f0-9]{16}$/);
    assert.notEqual(install.runtimeHomeDir, install.homeDir);
    assert.ok(fs.existsSync(install.runtimeHomeDir));
    assert.ok(fs.existsSync(install.socketDir));
    // The host the plugin was set up with ran the backend, with the managed environment it built.
    assert.deepEqual(
      stub.commands.map(({ executable, args }) => ({ executable, args })),
      [{ executable: process.execPath, args: [install.entryScript, 'doctor'] }],
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('managed agent-browser status ignores a bin shim without the backend package', () => {
  const stateDir = mkdtempForTestSync('agent-device-web-tool-');
  try {
    const installDir = path.join(stateDir, 'tools', 'agent-browser', '0.39.0');
    const binDir = path.join(installDir, 'package', 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'agent-browser'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(binDir, 'agent-browser.cmd'), '@echo off\n');
    fs.writeFileSync(path.join(installDir, 'manifest.json'), '{}');

    const status = getManagedAgentBrowserStatus({
      stateDir,
      host: { env: process.env, cwd: process.cwd(), ...realHostMachineFacts() },
    });

    assert.equal(status.entryScript, undefined);
    assert.equal(status.installed, false);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// npm itself is `npm.cmd` on Windows, so setup runs npm's JS entry there. POSIX
// keeps spawning `npm` from PATH, which was never broken.
for (const scenario of [
  {
    name: 'posix keeps spawning npm from PATH',
    platform: 'linux' as const,
    advertiseNpm: false,
    bundleNpm: false,
    expected: 'bare-npm' as const,
  },
  {
    name: 'windows uses the npm launcher advertised through npm_execpath',
    platform: 'win32' as const,
    advertiseNpm: true,
    bundleNpm: false,
    expected: 'advertised' as const,
  },
  {
    name: 'windows falls back to the npm bundled beside node',
    platform: 'win32' as const,
    advertiseNpm: false,
    bundleNpm: true,
    expected: 'bundled' as const,
  },
  {
    name: 'windows without npm fails with actionable guidance',
    platform: 'win32' as const,
    advertiseNpm: false,
    bundleNpm: false,
    expected: 'missing' as const,
  },
]) {
  test(`managed agent-browser setup resolves npm: ${scenario.name}`, async () => {
    const stateDir = mkdtempForTestSync('agent device web setup ');
    try {
      const advertised = writeFakeNpmCliScript(path.join(stateDir, 'advertised'));
      const nodeDir = path.join(stateDir, 'Program Files', 'nodejs');
      const bundled = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (scenario.bundleNpm) {
        fs.mkdirSync(path.dirname(bundled), { recursive: true });
        fs.writeFileSync(bundled, 'process.exit(0)\n');
      }
      if (scenario.advertiseNpm) vi.stubEnv('npm_execpath', advertised);
      else vi.stubEnv('npm_execpath', '');
      const spawned: SpawnedCommand[] = [];

      await withNodeRuntime(
        { version: '24.13.0', platform: scenario.platform, execPath: path.join(nodeDir, 'node') },
        async () => {
          const run = async () =>
            await withCommandExecutorOverride(
              async (cmd, args) => {
                spawned.push({ cmd, args });
                if (args.includes('install') && args.includes('--prefix')) {
                  writeFakeManagedAgentBrowserPackage(stateDir);
                }
                return { stdout: '', stderr: '', exitCode: 0 };
              },
              async () =>
                await setupManagedAgentBrowser({
                  stateDir,
                  toolbox: createWebHostStub({ stateDir }).toolbox,
                }),
            );
          if (scenario.expected === 'missing') {
            await assert.rejects(
              run,
              (error: unknown) =>
                error instanceof AppError &&
                error.code === 'TOOL_MISSING' &&
                error.message === 'npm not found in PATH' &&
                typeof error.details?.hint === 'string',
            );
            return;
          }
          await run();
        },
      );

      if (scenario.expected === 'missing') {
        assert.deepEqual(spawned, [], 'no command may be spawned when npm cannot be resolved');
        return;
      }
      const npmSpawn = spawned[0];
      const expectedNpm = scenario.expected === 'advertised' ? advertised : bundled;
      if (scenario.expected === 'bare-npm') {
        assert.equal(npmSpawn?.cmd, 'npm');
        assert.equal(npmSpawn?.args[0], 'install');
      } else {
        assert.equal(npmSpawn?.cmd, path.join(nodeDir, 'node'));
        assert.equal(npmSpawn?.args[0], expectedNpm);
        assert.equal(npmSpawn?.args[1], 'install');
      }
      assert.deepEqual(npmSpawn?.args.slice(npmSpawn.args.indexOf('install')), [
        'install',
        '--prefix',
        path.join(stateDir, 'tools', 'agent-browser', '0.39.0', 'package'),
        '--no-global',
        '--no-audit',
        '--no-fund',
        '--no-save',
        'agent-browser@0.39.0',
      ]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

test('attach-only setup skips Chrome and requires a CDP target until upgraded to a full install', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-attach-');
  const cdpUrl = 'ws://127.0.0.1:9222/devtools/browser/test-attach';
  const calls: string[][] = [];
  let installs = 0;
  let versionExitCode = 0;
  try {
    await withNodeRuntime({ version: '24.13.0', platform: 'linux' }, async () => {
      const toolbox = createWebHostStub({
        stateDir,
        env: { ...process.env, AGENT_BROWSER_CDP: cdpUrl },
      }).toolbox;
      const localToolbox = createWebHostStub({
        stateDir,
        env: { ...process.env, AGENT_BROWSER_CDP: '' },
      }).toolbox;
      await withCommandExecutorOverride(
        async (_cmd, args) => {
          if (args.includes('--prefix')) {
            installs++;
            writeFakeManagedAgentBrowserPackage(stateDir);
          } else {
            calls.push(args.slice(1));
            if (args[1] === '--version') {
              return {
                stdout: '',
                stderr: versionExitCode === 0 ? '' : 'backend unavailable',
                exitCode: versionExitCode,
              };
            }
          }
          return { stdout: '', stderr: '', exitCode: 0 };
        },
        async () => {
          const status = await setupManagedAgentBrowser({ stateDir, toolbox });
          assert.deepEqual(calls, [['--version']]);
          const manifest = JSON.parse(
            fs.readFileSync(path.join(status.installDir, 'manifest.json'), 'utf8'),
          );
          assert.equal(manifest.browserMode, 'attach-only');
          assert.ok(!JSON.stringify(manifest).includes(cdpUrl));
          await setupManagedAgentBrowser({ stateDir, toolbox });
          const doctor = await doctorManagedAgentBrowser({ stateDir, toolbox });
          assert.equal(doctor.exitCode, 0);

          versionExitCode = 1;
          const failedDoctor = await doctorManagedAgentBrowser({ stateDir, toolbox });
          assert.equal(failedDoctor.exitCode, 1);
          assert.equal(failedDoctor.stderr, 'backend unavailable');
          versionExitCode = 0;

          await assert.rejects(
            doctorManagedAgentBrowser({ stateDir, toolbox: localToolbox }),
            (error: unknown) =>
              error instanceof AppError &&
              error.code === 'TOOL_MISSING' &&
              String(error.details?.hint).includes('AGENT_BROWSER_CDP'),
          );
          await runManagedAgentBrowser(['snapshot'], { stateDir, toolbox, timeoutMs: 1_000 });
          await assert.rejects(
            runManagedAgentBrowser(['open', 'about:blank'], {
              stateDir,
              toolbox: localToolbox,
              timeoutMs: 1_000,
            }),
            (error: unknown) =>
              error instanceof AppError &&
              error.code === 'TOOL_MISSING' &&
              String(error.details?.hint).includes('AGENT_BROWSER_CDP'),
          );
          assert.deepEqual(calls, [['--version'], ['--version'], ['--version'], ['snapshot']]);

          calls.length = 0;
          await setupManagedAgentBrowser({ stateDir, toolbox: localToolbox });
          await setupManagedAgentBrowser({ stateDir, toolbox });
          await runManagedAgentBrowser(['open', 'about:blank'], {
            stateDir,
            toolbox: localToolbox,
            timeoutMs: 1_000,
          });
          assert.deepEqual(calls, [
            ['install'],
            ['doctor', '--offline', '--quick'],
            ['open', 'about:blank'],
          ]);
          assert.equal(installs, 1);
        },
      );
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a failed Chrome upgrade preserves the working attach-only install', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-upgrade-');
  const env = { ...process.env, AGENT_BROWSER_CDP: '' };
  try {
    const install = installFakeManagedAgentBrowser(stateDir);
    fs.writeFileSync(
      path.join(install.installDir, 'manifest.json'),
      JSON.stringify({ browserMode: 'attach-only' }),
    );
    await withNodeRuntime({ version: '24.13.0' }, async () => {
      const toolbox = createWebHostStub({ stateDir, env }).toolbox;
      await withCommandExecutorOverride(
        async (_cmd, args) => {
          assert.deepEqual(args.slice(1), ['install']);
          throw new Error('Chrome download interrupted');
        },
        async () => {
          await assert.rejects(
            setupManagedAgentBrowser({ stateDir, toolbox }),
            /Chrome download interrupted/,
          );
        },
      );
    });
    assert.equal(
      getManagedAgentBrowserStatus({
        stateDir,
        host: { env, cwd: process.cwd(), ...realHostMachineFacts() },
      }).browserMode,
      'attach-only',
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('managed agent-browser setup reports an install that produced no entry', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-setup-empty-');
  vi.stubEnv('npm_execpath', writeFakeNpmCliScript(stateDir));
  try {
    await withNodeRuntime({ version: '24.13.0' }, async () => {
      await withCommandExecutorOverride(
        // npm succeeds without writing the package, as an install redirected
        // out of the managed prefix would.
        async () => ({ stdout: '', stderr: '', exitCode: 0 }),
        async () =>
          await assert.rejects(
            () =>
              setupManagedAgentBrowser({
                stateDir,
                toolbox: createWebHostStub({ stateDir }).toolbox,
              }),
            (error: unknown) =>
              error instanceof AppError &&
              error.code === 'TOOL_MISSING' &&
              error.message === 'Managed web backend install produced no runnable entry.',
          ),
      );
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('managed agent-browser setup gives the install lock back on every path out', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-setup-lock-');
  vi.stubEnv('npm_execpath', writeFakeNpmCliScript(stateDir));
  try {
    await withNodeRuntime({ version: '24.13.0' }, async () => {
      await withCommandExecutorOverride(
        async (_cmd: string, args: readonly string[]) => {
          if (args.includes('install') && args.includes('--prefix')) {
            writeFakeManagedAgentBrowserPackage(stateDir);
          }
          return { stdout: '', stderr: '', exitCode: 0 };
        },
        async () => {
          await setupManagedAgentBrowser({
            stateDir,
            toolbox: createWebHostStub({ stateDir }).toolbox,
          });
          // The package exists by now, so this second call returns from *inside* the lock
          // rather than running to the end of it.
          await setupManagedAgentBrowser({
            stateDir,
            toolbox: createWebHostStub({ stateDir }).toolbox,
          });
        },
      );
    });
  } finally {
    assert.deepEqual(lockPathsUnder(stateDir), []);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('managed agent-browser setup asks its host to hold the install lock', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-setup-host-lock-');
  vi.stubEnv('npm_execpath', writeFakeNpmCliScript(stateDir));
  try {
    await withNodeRuntime({ version: '24.13.0' }, async () => {
      const stub = createWebHostStub({ stateDir });
      await withCommandExecutorOverride(
        async (_cmd: string, args: readonly string[]) => {
          if (args.includes('install') && args.includes('--prefix')) {
            writeFakeManagedAgentBrowserPackage(stateDir);
          }
          return { stdout: '', stderr: '', exitCode: 0 };
        },
        async () =>
          await setupManagedAgentBrowser({
            stateDir,
            toolbox: stub.toolbox,
          }),
      );

      // One lock request, naming the install lock beside the managed package. Nothing here proves a
      // `ps` was spawned: the plugin carries no process tool at all, so the only identity read a
      // claim can make is the one the host answers inside the request.
      const lockReads = stub.processReads.filter((read) => read.kind === 'lock');
      assert.equal(lockReads.length, 1);
      assert.deepEqual(lockReads[0], {
        kind: 'lock',
        pids: [],
        lockDirPath: path.join(stateDir, 'tools', 'agent-browser', '.agent-browser-install.lock'),
        timeoutMs: 5 * 60_000,
        description: 'managed agent-browser setup',
      });
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

function lockPathsUnder(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (!entry.isDirectory()) return [];
    return [...(entry.name.endsWith('.lock') ? [entryPath] : []), ...lockPathsUnder(entryPath)];
  });
}

function expectedMissingInstallHint(): string {
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (nodeMajor < 24) {
    return `Web automation requires Node 24+; current Node is ${process.version}.`;
  }
  return 'Run `agent-device web setup` to install the managed web backend.';
}
