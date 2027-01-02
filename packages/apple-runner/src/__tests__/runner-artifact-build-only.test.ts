import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, onTestFinished, test, vi } from 'vitest';
import { resetAllProcessMemosForTests } from '@agent-device/kernel/ttl-memo';
import type { ExecResult } from '@agent-device/host-kit/command';
import { appleRunnerTestHost } from '../test-host.ts';
import { buildAppleRunnerCacheWithoutDevice, ensureXctestrunArtifact } from '../runner-artifact.ts';
import { runnerCacheBuildDevice } from '../apple-runner-platform.ts';
import {
  resolveExpectedRunnerCacheMetadata,
  resolveRunnerCacheKey,
  resolveRunnerKeyedDerivedPath,
} from '../runner-cache-metadata.ts';
import { IOS_SIMULATOR } from './device-fixtures.ts';
import { seedRunnerProductBundle, writeXctestrunFixture } from './runner-xctestrun.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';

// The release download needs an unset override, and the default path is the real home directory.
const defaultDerived = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('../runner-cache-metadata.ts', async (importActual) => {
  const actual = await importActual<typeof import('../runner-cache-metadata.ts')>();
  return {
    ...actual,
    resolveRunnerDerivedPath: (...args: Parameters<typeof actual.resolveRunnerDerivedPath>) =>
      defaultDerived.path ?? actual.resolveRunnerDerivedPath(...args),
  };
});

const XCTESTRUN_NAME =
  'AgentDeviceRunner_AgentDeviceRunnerUITests_iphonesimulator27.0-x86_64.xctestrun';

const runCmdStreaming = vi.fn();
let projectRoot: string;
let derived: string;

beforeEach(() => {
  resetAllProcessMemosForTests();
  projectRoot = mkdtempForTestSync('agent-device-runner-cache-build-root-');
  fs.mkdirSync(
    path.join(projectRoot, 'apple', 'runner', 'AgentDeviceRunner', 'AgentDeviceRunner.xcodeproj'),
    { recursive: true },
  );
  derived = mkdtempForTestSync('agent-device-runner-cache-build-derived-');
  process.env.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH = derived;
  runCmdStreaming.mockReset().mockImplementation(xcodebuildWritingSimulatorArtifacts);
  appleRunnerTestHost.update({
    runCmdStreaming,
    findProjectRoot: () => projectRoot,
    readVersion: () => '0.0.0-test',
  });
});

afterEach(() => {
  delete process.env.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH;
});

/**
 * The property #5510 rests on, and the one that makes a build with no device worth waiting for: the
 * cache it certifies is keyed exactly as a real simulator's start keys its own, so that start reuses
 * these bytes instead of paying the build. Both halves are pinned: the identity the two routes key
 * on, and the one place they differ, the `xcodebuild` destination.
 */
test('a runner cache build with no device certifies the cache a real simulator start reuses', async () => {
  const built = await buildAppleRunnerCacheWithoutDevice({ timeoutMs: 60_000 });

  assert.equal(built.cache, 'miss');
  assert.equal(built.artifact, 'rebuilt');
  assert.equal(built.destinationFamily, 'generic/platform=iOS Simulator');

  // The build identity carries no udid, yet its cache identity is a real simulator's, field for
  // field, so the two routes key and certify the same entry.
  const asSimulator = resolveExpectedRunnerCacheMetadata(IOS_SIMULATOR);
  assert.deepEqual(resolveExpectedRunnerCacheMetadata(runnerCacheBuildDevice()), asSimulator);
  assert.equal(built.cacheKey, resolveRunnerCacheKey(asSimulator));
  assert.equal(
    resolveRunnerKeyedDerivedPath(runnerCacheBuildDevice(), asSimulator),
    resolveRunnerKeyedDerivedPath(IOS_SIMULATOR, asSimulator),
  );

  const destination: string[] = runCmdStreaming.mock.calls[0]![1];
  assert.equal(destination.at(destination.indexOf('-destination') + 1), built.destinationFamily);
  // A destination naming a udid would resolve to nothing: this caller has none.
  assert.ok(!destination.some((arg) => arg.includes('id=')));

  // The reuse a following start answers with. The leg starts no runner of its own, so the daemon
  // reports no connect or health-check time for it.
  const reused = await ensureXctestrunArtifact(IOS_SIMULATOR, {});
  assert.equal(reused.cache, 'exact');
  assert.equal(reused.artifact, 'valid');
  assert.equal(reused.xctestrunPath, built.xctestrunPath);
  assert.equal(runCmdStreaming.mock.calls.length, 1);
});

test('a cache build waiting behind another caller stops on its own deadline', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runCmdStreaming.mockImplementationOnce(async (command, args) => {
    entered.resolve();
    await release.promise;
    return await xcodebuildWritingSimulatorArtifacts(command, args);
  });

  const first = buildAppleRunnerCacheWithoutDevice();
  try {
    await entered.promise;
    await assert.rejects(buildAppleRunnerCacheWithoutDevice({ timeoutMs: 100 }), {
      details: {
        phase: 'runner_xctestrun_cache_lock',
        reason: 'runner_phase_budget_exhausted',
        retriable: true,
      },
    });
  } finally {
    release.resolve();
    await first;
  }
  assert.equal(runCmdStreaming.mock.calls.length, 1);
});

test.each([
  { timeoutMs: 15_000, downloads: 0 },
  { timeoutMs: 240_000, downloads: 1 },
])(
  'a build with $timeoutMs ms on Xcode 26 tries $downloads downloads and compiles',
  async ({ timeoutMs, downloads }) => {
    defaultDerived.path = derived;
    delete process.env.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH;
    appleRunnerTestHost.update({ readVersion: () => '1.2.3', readHostCpuArchSync: () => 'arm64' });
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    onTestFinished(() => {
      defaultDerived.path = undefined;
      vi.unstubAllGlobals();
    });

    const built = await buildAppleRunnerCacheWithoutDevice({ timeoutMs });

    assert.equal(built.artifact, 'rebuilt');
    assert.equal(runCmdStreaming.mock.calls.length, 1);
    assert.equal(fetch.mock.calls.length, downloads);
    assert.ok(built.xctestrunPath.startsWith(derived));
  },
);

/**
 * Stands in for `xcodebuild build-for-testing -destination generic/platform=iOS Simulator`: with no
 * single destination architecture it emits universal binaries, whose xctestrun names one arch
 * anyway. The name is not what the decision under test reads; that the tree lands in the cache is.
 */
async function xcodebuildWritingSimulatorArtifacts(
  _command: string,
  args: string[],
): Promise<ExecResult> {
  const productsRoot = args.find((arg) => arg.startsWith('SYMROOT='))!.slice('SYMROOT='.length);
  await seedRunnerProductBundle(
    path.join(productsRoot, 'Debug-iphonesimulator', 'AgentDeviceRunner.app'),
  );
  writeXctestrunFixture(path.join(productsRoot, XCTESTRUN_NAME), {
    projectRoot,
    productRelativePaths: ['Debug-iphonesimulator/AgentDeviceRunner.app'],
  });
  return { exitCode: 0, stdout: '', stderr: '' };
}
