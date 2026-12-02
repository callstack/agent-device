import {
  bindTestCommandHost,
  installFakeManagedAgentBrowser,
  visitProxyProofRoute,
  withNodeRuntime,
  writeFakeManagedAgentBrowserPackage,
} from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import {
  getManagedAgentBrowserStatus,
  runManagedAgentBrowser,
  setupManagedAgentBrowser,
} from './agent-browser-tool.ts';
import { mkdtempForTestSync, writeFakeNpmCliScript } from './__tests__/test-utils.ts';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import { createAgentBrowserWebProvider } from './agent-browser-provider.ts';

bindTestCommandHost();

type SpawnedCommand = { cmd: string; args: readonly string[] };

test('managed agent-browser reports actionable guidance when install is missing', async () => {
  const stateDir = mkdtempForTestSync('agent-device-web-tool-');
  try {
    await assert.rejects(
      () =>
        runManagedAgentBrowser(['doctor'], {
          host: { env: process.env, cwd: process.cwd() },
          stateDir,
          timeoutMs: 1_000,
        }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'TOOL_MISSING' &&
        error.details?.installDir === path.join(stateDir, 'tools', 'agent-browser', '0.42.0') &&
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
          host: { env: process.env, cwd: process.cwd() },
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

    await withCommandExecutorOverride(
      async (_cmd, _args, options) => {
        env = options.env;
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async () =>
        await runManagedAgentBrowser(['doctor'], {
          host: { env: process.env, cwd: process.cwd() },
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
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('confined browser launch ignores inherited browser connection settings', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-web-');
  installFakeManagedAgentBrowser(stateDir);
  const environments: NodeJS.ProcessEnv[] = [];
  const host = {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGENT_BROWSER_CDP: '9222',
      AGENT_BROWSER_AUTO_CONNECT: '1',
      AGENT_BROWSER_PROVIDER: 'remote',
      AGENT_BROWSER_ARGS: '--no-proxy-server',
      HTTP_PROXY: 'http://127.0.0.1:99',
    },
  };
  try {
    await withCommandExecutorOverride(
      async (_cmd, args, options) => {
        if (await visitProxyProofRoute(args, options.env))
          return { stdout: '', stderr: '', exitCode: 0 };
        environments.push(options.env ?? {});
        return { stdout: '{"success":true,"data":{"closed":true}}', stderr: '', exitCode: 0 };
      },
      async () => {
        const provider = createAgentBrowserWebProvider({
          host,
          stateDir,
          publicNetworkOnly: true,
          session: 'tenant-session',
        });
        await provider.open('https://example.test');
        await provider.close();
      },
    );
    const launch = environments[0];
    assert.ok(launch);
    assert.equal(launch.AGENT_BROWSER_CDP, undefined);
    assert.equal(launch.AGENT_BROWSER_AUTO_CONNECT, undefined);
    assert.equal(launch.AGENT_BROWSER_PROVIDER, undefined);
    assert.equal(launch.HTTP_PROXY, undefined);
    assert.equal(launch.AGENT_BROWSER_PROXY_BYPASS, '<-loopback>');
    assert.match(launch.AGENT_BROWSER_PROXY ?? '', /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
    assert.equal(launch.AGENT_BROWSER_ARGS?.includes('--no-proxy-server'), false);
    assert.match(launch.AGENT_BROWSER_SOCKET_DIR ?? '', /\/adwc\//u);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('confined open closes the browser when it cannot prove the proxy route', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-proof-');
  installFakeManagedAgentBrowser(stateDir);
  const commands: string[][] = [];
  try {
    await withCommandExecutorOverride(
      async (_cmd, args) => {
        commands.push(args.slice(1));
        return { stdout: '{"success":true,"data":{"closed":true}}', stderr: '', exitCode: 0 };
      },
      async () => {
        await assert.rejects(
          createAgentBrowserWebProvider({
            host: { env: process.env, cwd: process.cwd() },
            stateDir,
            publicNetworkOnly: true,
            session: 'tenant-session',
          }).open('https://example.test'),
          (error: unknown) =>
            error instanceof AppError &&
            error.details?.reason === 'remote_web_browser_unconfined' &&
            error.details.routeProofExitCode === 0 &&
            error.details.routeProofObserved === false,
        );
      },
    );
    assert.deepEqual(
      commands.map(([command]) => command),
      ['open', 'close'],
    );
    assert.match(
      commands[0]?.[1] ?? '',
      /^http:\/\/agent-device-proxy-proof\.invalid\/[a-f0-9]{32}$/u,
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('confined proof cancellation keeps the caller error and allows shutdown to be retried', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-proof-cancel-');
  installFakeManagedAgentBrowser(stateDir);
  const controller = new AbortController();
  const aborted = createRequestCanceledError();
  const run = {
    host: { env: process.env, cwd: process.cwd() },
    stateDir,
    publicNetworkOnly: true as const,
    session: 'tenant-session',
    timeoutMs: 1,
    interpretClose: ({ stdout }: { stdout: string }): unknown => JSON.parse(stdout),
  };
  const closeProxies: (string | undefined)[] = [];
  let proofArgs: readonly string[] = [];
  await withCommandExecutorOverride(
    async (_cmd, args, options) => {
      if (args[1] === 'open') {
        proofArgs = args;
        assert.equal(options.signal, controller.signal);
        controller.abort();
        throw aborted;
      }
      assert.equal(args[1], 'close');
      assert.equal(options.signal, undefined);
      assert.ok(options.timeoutMs && options.timeoutMs > run.timeoutMs);
      assert.equal(await visitProxyProofRoute(proofArgs, options.env), true);
      closeProxies.push(options.env?.AGENT_BROWSER_PROXY);
      return {
        stdout: JSON.stringify({ closed: closeProxies.length > 1 }),
        stderr: '',
        exitCode: 0,
      };
    },
    async () => {
      await assert.rejects(
        runManagedAgentBrowser(['open', 'https://example.test'], {
          ...run,
          signal: controller.signal,
        }),
        (error: unknown) => error === aborted,
      );
      await assert.rejects(runManagedAgentBrowser(['snapshot'], run), {
        code: 'UNSUPPORTED_OPERATION',
      });
      const retry = { ...run, timeoutMs: 30_000 };
      await runManagedAgentBrowser(['close'], retry);
      await runManagedAgentBrowser(['close'], retry);
    },
  );
  assert.equal(closeProxies.length, 2);
  assert.equal(closeProxies[0], closeProxies[1]);
});

test('confined browser retains its proxy through failed navigation and unconfirmed close', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-close-');
  installFakeManagedAgentBrowser(stateDir);
  const options = {
    host: { env: process.env, cwd: process.cwd() },
    stateDir,
    publicNetworkOnly: true as const,
    session: 'tenant-session',
  };
  const provider = createAgentBrowserWebProvider(options);
  const closeProxies: (string | undefined)[] = [];
  let proofArgs: readonly string[] = [];
  let navigationFails = false;
  await withCommandExecutorOverride(
    async (_cmd, args, options) => {
      if (args[1] !== 'close') {
        if (await visitProxyProofRoute(args, options.env)) proofArgs = args;
        else if (navigationFails)
          return {
            stdout: '{"success":false,"error":"Navigation failed"}',
            stderr: '',
            exitCode: 0,
          };
        return { stdout: '{"success":true}', stderr: '', exitCode: 0 };
      }
      assert.equal(await visitProxyProofRoute(proofArgs, options.env), true);
      closeProxies.push(options.env?.AGENT_BROWSER_PROXY);
      const data = closeProxies.length === 1 ? { confirmation_required: true } : { closed: true };
      return { stdout: JSON.stringify({ success: true, data }), stderr: '', exitCode: 0 };
    },
    async () => {
      await provider.open('https://example.test');
      await assert.rejects(runManagedAgentBrowser(['close'], { ...options, timeoutMs: 1_000 }), {
        code: 'UNSUPPORTED_OPERATION',
      });
      navigationFails = true;
      await assert.rejects(provider.open('https://example.test'), /Navigation failed/u);
      await assert.rejects(
        provider.close(),
        (error: unknown) =>
          error instanceof AppError && error.details?.confirmationRequired === true,
      );
      await provider.close();
      await provider.close();
    },
  );
  assert.equal(closeProxies.length, 2);
  assert.match(closeProxies[0] ?? '', /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  assert.equal(closeProxies[1], closeProxies[0]);
});

test('confined browser retries unconfirmed first-open rollback without another request', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-rollback-');
  installFakeManagedAgentBrowser(stateDir);
  const provider = createAgentBrowserWebProvider({
    host: { env: process.env, cwd: process.cwd() },
    stateDir,
    publicNetworkOnly: true,
    session: 'tenant-session',
  });
  const closeProxies: (string | undefined)[] = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await withCommandExecutorOverride(
      async (_cmd, args, options) => {
        if (args[1] === 'open') {
          const proof = await visitProxyProofRoute(args, options.env);
          return {
            stdout: proof ? '{"success":true}' : '{"success":false,"error":"Navigation failed"}',
            stderr: '',
            exitCode: 0,
          };
        }
        assert.equal(args[1], 'close');
        closeProxies.push(options.env?.AGENT_BROWSER_PROXY);
        const data = closeProxies.length === 1 ? { confirmation_required: true } : { closed: true };
        return { stdout: JSON.stringify({ success: true, data }), stderr: '', exitCode: 0 };
      },
      async () => {
        await assert.rejects(provider.open('https://example.test'), /Navigation failed/u);
        await assert.rejects(
          provider.close(),
          (error: unknown) =>
            error instanceof AppError && error.details?.confirmationRequired === true,
        );
        assert.equal(closeProxies.length, 1);
        await vi.advanceTimersByTimeAsync(30_000);
        assert.equal(closeProxies.length, 2);
        await provider.close();
        await vi.advanceTimersByTimeAsync(30_000);
      },
    );
    assert.match(closeProxies[0] ?? '', /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
    assert.deepEqual(closeProxies, [closeProxies[0], closeProxies[0]]);
  } finally {
    vi.useRealTimers();
  }
});

test('managed agent-browser status ignores a bin shim without the backend package', () => {
  const stateDir = mkdtempForTestSync('agent-device-web-tool-');
  try {
    const installDir = path.join(stateDir, 'tools', 'agent-browser', '0.42.0');
    const binDir = path.join(installDir, 'package', 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'agent-browser'), '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(path.join(binDir, 'agent-browser.cmd'), '@echo off\n');
    fs.writeFileSync(path.join(installDir, 'manifest.json'), '{}');

    const status = getManagedAgentBrowserStatus({
      stateDir,
      host: { env: process.env, cwd: process.cwd() },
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
                  host: { env: process.env, cwd: process.cwd() },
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
        path.join(stateDir, 'tools', 'agent-browser', '0.42.0', 'package'),
        '--no-global',
        '--no-audit',
        '--no-fund',
        '--no-save',
        'agent-browser@0.42.0',
      ]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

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
                host: { env: process.env, cwd: process.cwd() },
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
            host: { env: process.env, cwd: process.cwd() },
          });
          // The package exists by now, so this second call returns from *inside* the lock
          // rather than running to the end of it.
          await setupManagedAgentBrowser({
            stateDir,
            host: { env: process.env, cwd: process.cwd() },
          });
        },
      );
    });
  } finally {
    assert.deepEqual(lockPathsUnder(stateDir), []);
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
