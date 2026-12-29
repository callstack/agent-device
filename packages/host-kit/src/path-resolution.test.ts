import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AppError } from '@agent-device/kernel/errors';
import { executablePaths } from './command.ts';
import { mkdtempForTestSync } from './internal/tmp-dir.fixtures.ts';
import {
  expandUserHomePath,
  hasParentPathStep,
  resolveDeviceClaimRoot,
  resolveNpmCommand,
  resolveUserConfigPath,
  resolveUserPath,
} from './path-resolution.ts';

test('expandUserHomePath expands the current user home prefix', () => {
  const env = { HOME: '/tmp/agent-device-home' };

  assert.equal(expandUserHomePath('~', { env }), '/tmp/agent-device-home');
  assert.equal(
    expandUserHomePath('~/flows/replay.ad', { env }),
    path.join('/tmp/agent-device-home', 'flows', 'replay.ad'),
  );
});

test('expandUserHomePath expands backslash home prefix only on Windows', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    assert.equal(
      expandUserHomePath(String.raw`~\flows\replay.ad`, { env: { HOME: String.raw`C:\home` } }),
      String.raw`C:\home\flows\replay.ad`,
    );
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.equal(
      expandUserHomePath(String.raw`~\flows\replay.ad`, { env: { HOME: '/tmp/home' } }),
      String.raw`~\flows\replay.ad`,
    );
  } finally {
    Object.defineProperty(process, 'platform', original!);
  }
});

test('hasParentPathStep checks host separators before expansion', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.equal(hasParentPathStep('../state'), true);
    assert.equal(hasParentPathStep('/tmp/agent-device/../state'), true);
    assert.equal(hasParentPathStep('..'), true);
    assert.equal(hasParentPathStep('./state'), false);
    assert.equal(hasParentPathStep(String.raw`state\..\other`), false);

    Object.defineProperty(process, 'platform', { value: 'win32' });
    assert.equal(hasParentPathStep(String.raw`..\state`), true);
    assert.equal(hasParentPathStep('../state'), true);
    assert.equal(hasParentPathStep(String.raw`C:\state\..\other`), true);
    assert.equal(hasParentPathStep(String.raw`C:\state`), false);
  } finally {
    Object.defineProperty(process, 'platform', original!);
  }
});

test('resolveUserPath expands home-prefixed and absolute paths', () => {
  const env = { HOME: '/tmp/agent-device-home' };
  const absolutePath = '/tmp/agent-device-absolute.ad';

  assert.equal(
    resolveUserPath('~/flows/replay.ad', { cwd: '/tmp/ignored', env }),
    path.join('/tmp/agent-device-home', 'flows', 'replay.ad'),
  );
  assert.equal(resolveUserPath(absolutePath, { cwd: '/tmp/ignored', env }), absolutePath);
});

// The plugin store and the CLI config loader both need this answer, so it is owned here rather
// than behind either of them; these are the three shapes both consumers depend on.
test('resolveUserConfigPath resolves the home, the relocated home, and rejects a relative one', () => {
  assert.equal(
    resolveUserConfigPath({ HOME: '/tmp/agent-device-home' }),
    path.join('/tmp/agent-device-home', '.agent-device', 'config.json'),
  );
  // `~/...` expands through this same env object, so HOME is pinned here too: omitting it would
  // let the expectation drift to `os.homedir()` while the expansion went elsewhere.
  assert.equal(
    resolveUserConfigPath({ HOME: '/tmp/agent-device-home', AGENT_DEVICE_HOME: '~/relocated' }),
    path.join('/tmp/agent-device-home', 'relocated', 'config.json'),
  );
  assert.throws(() => resolveUserConfigPath({ AGENT_DEVICE_HOME: './relative' }), {
    code: 'INVALID_ARGS',
  });
});

test('a relative claims dir is refused instead of following the working directory', () => {
  assert.throws(
    () => resolveDeviceClaimRoot({ AGENT_DEVICE_CLAIMS_DIR: 'claims' }),
    (error: unknown) =>
      (error as { details?: { reason?: string } }).details?.reason === 'relative_claims_dir',
  );
});

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempForTestSync('agent-device-npm-command-');
  return run(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('resolveNpmCommand returns bare npm on POSIX', async () => {
  const resolved = await resolveNpmCommand({
    env: {},
    hostOs: 'linux',
    nodeExecutablePath: '/usr/bin/node',
    args: ['install', '--no-audit'],
    hint: 'custom hint',
  });
  assert.deepEqual(resolved, { command: 'npm', args: ['install', '--no-audit'] });
});

test('resolveNpmCommand on Windows resolves npm_execpath, bundled npm-cli.js, native npm.exe on PATH, or throws TOOL_MISSING', async () => {
  await withTempDir(async (dir) => {
    const nodeExecPath = path.join(dir, 'nodejs', 'node.exe');
    const bundled = path.join(dir, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const advertised = path.join(dir, 'custom-npm', 'bin', 'npm-cli.js');
    const pathDir = path.join(dir, 'bin');
    const npmExe = path.join(pathDir, 'npm.exe');
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.mkdirSync(path.dirname(advertised), { recursive: true });
    fs.mkdirSync(pathDir, { recursive: true });
    fs.writeFileSync(bundled, '');
    fs.writeFileSync(advertised, '');
    fs.writeFileSync(npmExe, '');
    fs.chmodSync(npmExe, 0o755);

    const fromEnv = await resolveNpmCommand({
      env: { npm_execpath: advertised },
      hostOs: 'win32',
      nodeExecutablePath: nodeExecPath,
      args: ['install'],
      hint: 'custom hint',
      findExecutable: executablePaths,
    });
    assert.deepEqual(fromEnv, { command: nodeExecPath, args: [advertised, 'install'] });

    const fromBundled = await resolveNpmCommand({
      env: { npm_execpath: path.join(dir, 'pnpm.cjs') },
      hostOs: 'win32',
      nodeExecutablePath: nodeExecPath,
      args: ['install'],
      hint: 'custom hint',
      findExecutable: executablePaths,
    });
    assert.deepEqual(fromBundled, { command: nodeExecPath, args: [bundled, 'install'] });

    fs.rmSync(bundled);
    const fromPath = await resolveNpmCommand({
      env: { PATH: pathDir },
      hostOs: 'win32',
      nodeExecutablePath: nodeExecPath,
      args: ['install', '--json'],
      hint: 'custom hint',
      findExecutable: executablePaths,
    });
    assert.deepEqual(fromPath, { command: npmExe, args: ['install', '--json'] });

    await assert.rejects(
      () =>
        resolveNpmCommand({
          env: { PATH: '' },
          hostOs: 'win32',
          nodeExecutablePath: nodeExecPath,
          args: ['install'],
          hint: 'specific npm-cli.js hint',
          findExecutable: executablePaths,
        }),
      (error: unknown) => {
        const failure = error as AppError;
        return (
          failure.code === 'TOOL_MISSING' &&
          failure.message === 'npm not found in PATH' &&
          failure.details?.hint === 'specific npm-cli.js hint'
        );
      },
    );
  });
});
