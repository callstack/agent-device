import fs from 'node:fs';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { computeDaemonCodeSignature } from '@agent-device/host-kit/code-signature';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { daemonRuntimeDepsFixture } from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { startDaemonRuntime, type DaemonRuntimeOptions } from './daemon-runtime.ts';

// Which tree the daemon runs from is a fact about the host process, so the test supplies it.
const runningTree = vi.hoisted(() => ({ root: undefined as string | undefined }));
vi.mock('@agent-device/host-kit/version', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/version')>();
  return { ...actual, findProjectRoot: () => runningTree.root ?? actual.findProjectRoot() };
});

/**
 * A two-module daemon tree. `package.json` beside `src/daemon.ts` is what marks a checkout;
 * `dist/` alone is installed.
 */
function runFromTree(sourceDir: 'src' | 'dist') {
  const root = fs.realpathSync.native(mkdtempForTestSync('agent-device-daemon-identity-tree-'));
  const extension = sourceDir === 'src' ? 'ts' : 'js';
  const entryPath = path.join(root, sourceDir, `daemon.${extension}`);
  const dependencyPath = path.join(root, sourceDir, `dependency.${extension}`);
  fs.mkdirSync(path.dirname(entryPath));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(entryPath, `import './dependency.${extension}';\n`);
  fs.writeFileSync(dependencyPath, 'export const dependency = 1;\n');

  const argv = process.argv;
  process.argv = [argv[0]!, entryPath];
  runningTree.root = root;
  onTestFinished(() => {
    process.argv = argv;
    runningTree.root = undefined;
  });
  return { root, entryPath, dependencyPath };
}

/** Starts one runtime and returns what it registered, with the tree's modules it read to do so. */
async function startAndReadRegistration(
  treeRoot: string,
  codeIdentity?: DaemonRuntimeOptions['codeIdentity'],
) {
  const stateDir = mkdtempForTestSync('agent-device-daemon-identity-state-');
  const reads = vi.spyOn(fs, 'readFileSync');
  try {
    const runtime = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
      composeDeps: daemonRuntimeDepsFixture(),
      codeIdentity,
    });
    try {
      const graphReads = reads.mock.calls.filter(([file]) =>
        String(file).startsWith(`${treeRoot}${path.sep}`),
      ).length;
      const { codeOrigin, codeSignature } = JSON.parse(
        fs.readFileSync(resolveDaemonPaths(stateDir).infoPath, 'utf8'),
      ) as { codeOrigin?: string; codeSignature?: string };
      return { identity: { codeOrigin, codeSignature }, graphReads };
    } finally {
      await runtime.close();
    }
  } finally {
    reads.mockRestore();
  }
}

test('an installed daemon registers its origin without reading its code graph', async () => {
  const { root } = runFromTree('dist');

  expect(await startAndReadRegistration(root)).toStrictEqual({
    identity: { codeOrigin: 'installed', codeSignature: undefined },
    graphReads: 0,
  });
});

test('a checkout daemon replays its cached signature until an imported module changes', async () => {
  const { root, entryPath, dependencyPath } = runFromTree('src');
  const initial = computeDaemonCodeSignature(entryPath, root);
  expect(initial).toMatch(/^graph:2:/);

  const cold = await startAndReadRegistration(root);
  const warm = await startAndReadRegistration(root);
  fs.writeFileSync(dependencyPath, 'export const dependency = 1000;\n');
  const edited = await startAndReadRegistration(root);

  const changed = computeDaemonCodeSignature(entryPath, root);
  expect(changed).not.toBe(initial);
  expect([cold, warm, edited]).toStrictEqual([
    { identity: { codeOrigin: 'checkout', codeSignature: initial }, graphReads: 2 },
    { identity: { codeOrigin: 'checkout', codeSignature: initial }, graphReads: 0 },
    { identity: { codeOrigin: 'checkout', codeSignature: changed }, graphReads: 2 },
  ]);
});

test('a supplied code identity is registered as given instead of the running tree', async () => {
  const { root } = runFromTree('src');

  expect(
    await startAndReadRegistration(root, {
      origin: 'checkout',
      codeSignature: 'graph:1:embedded',
    }),
  ).toStrictEqual({
    identity: { codeOrigin: 'checkout', codeSignature: 'graph:1:embedded' },
    graphReads: 0,
  });
});

test('a checkout daemon without a process entry registers an unknown signature', async () => {
  const { root } = runFromTree('src');
  process.argv = [process.argv[0]!];

  expect(await startAndReadRegistration(root)).toStrictEqual({
    identity: { codeOrigin: 'checkout', codeSignature: 'unknown' },
    graphReads: 0,
  });
});
