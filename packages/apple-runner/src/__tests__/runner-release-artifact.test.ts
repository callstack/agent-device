import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  resolveRunnerBundleBuildSettings,
  resolveRunnerSandboxBuildArgs,
  type RunnerXctestrunCacheMetadata,
} from '../runner-cache-metadata.ts';
import { evaluateExistingXctestrun } from '../runner-cache.ts';
import { resolveReleasedXctestrunArtifact } from '../runner-release-artifact.ts';
import { appleRunnerTestHost } from '../test-host.ts';
import { makeScratchDir, writeXctestrunFixture } from './runner-xctestrun.fixtures.ts';

const expectedCacheMetadata: RunnerXctestrunCacheMetadata = {
  schemaVersion: 3,
  packageVersion: '0.21.44',
  runnerSourceFingerprint: 'source',
  platformName: 'iOS',
  deviceKind: 'simulator',
  target: 'mobile',
  buildDestinationFamily: 'generic/platform=iOS Simulator',
  runnerBundleBuildSettings: resolveRunnerBundleBuildSettings({}),
  runnerSigningBuildSettings: [],
  runnerPerformanceBuildSettings: [],
  runnerArchBuildSettings: [],
  runnerSandboxBuildArgs: resolveRunnerSandboxBuildArgs({}),
  xcodeVersion: '27.1',
  xcodeBuildVersion: '27A9275',
  sdkName: 'iphonesimulator',
  sdkVersion: '27.1',
  sdkBuildVersion: '24A94232',
};

it.each([
  { name: 'matching archive', match: true },
  { name: 'wrong package version', manifest: { version: '0.0.1' } },
  { name: 'wrong Xcode version', manifest: { xcodeVersion: '27.2' } },
  { name: 'wrong Xcode build', manifest: { xcodeBuildVersion: 'other' } },
  { name: 'wrong SDK name', manifest: { sdkName: 'iphoneos' } },
  { name: 'wrong SDK version', manifest: { sdkVersion: '27.2' } },
  { name: 'wrong SDK build', manifest: { sdkBuildVersion: 'other' } },
  { name: 'wrong architecture', manifest: { architecture: 'x64' } },
  { name: 'wrong sources', manifest: { runnerSourceFingerprint: 'other' } },
  { name: 'checksum mismatch', download: 'wrong bytes' },
  { name: 'archive missing', archiveStatus: 404 },
])(
  'certifies only matching release products ($name)',
  async ({ match, manifest, download, archiveStatus }) => {
    const derived = await makeScratchDir();
    const xctestrun = 'runner.xctestrun';
    const archive = 'test archive';
    const product = 'Debug-iphonesimulator/Runner.app';
    const extractRunnerReleaseArchive = vi.fn(async ({ outputRoot }: { outputRoot: string }) => {
      fs.mkdirSync(path.join(outputRoot, product), { recursive: true });
      fs.writeFileSync(path.join(outputRoot, product, 'Runner'), 'executable');
      writeXctestrunFixture(path.join(outputRoot, xctestrun), {
        projectRoot: derived,
        productRelativePaths: [product],
      });
    });
    appleRunnerTestHost.update({ readHostCpuArchSync: () => 'arm64', extractRunnerReleaseArchive });
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('.manifest.json')
        ? Response.json({
            ...expectedCacheMetadata,
            version: expectedCacheMetadata.packageVersion,
            architecture: 'arm64',
            sha256: createHash('sha256').update(archive).digest('hex'),
            xctestrun,
            ...manifest,
          })
        : new Response(archiveStatus ? null : (download ?? archive), { status: archiveStatus }),
    );
    vi.stubGlobal('fetch', fetch);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const result = await resolveReleasedXctestrunArtifact({
      derived,
      expectedCacheMetadata,
      options: {},
      assertAdmitted: () => {},
    });
    expect(fetch).toHaveBeenCalledTimes(manifest ? 1 : 2);
    if (match) {
      expect(result?.cache).toBe('release');
      expect(result?.xctestrunPath).toContain(xctestrun);
      expect(extractRunnerReleaseArchive).toHaveBeenCalledOnce();
      const existing = await evaluateExistingXctestrun({ derived, expectedCacheMetadata });
      expect(existing.reason).toBe('reuse_ready');
    } else {
      expect(result).toBeNull();
      expect(extractRunnerReleaseArchive).not.toHaveBeenCalled();
      expect(fs.readdirSync(derived)).toEqual([]);
    }
  },
);

it.each([
  { name: 'HTTP 404', reply: async () => new Response(null, { status: 404 }), calls: 1 },
  {
    name: 'connection failure',
    reply: async () => {
      throw new Error('offline');
    },
    calls: 1,
  },
  { name: 'Intel host', arch: 'x64', calls: 0 },
  { name: 'older Xcode', xcodeVersion: '16.4', calls: 0 },
] as const)('falls back without creating products ($name)', async (scenario) => {
  const derived = await makeScratchDir();
  const extractRunnerReleaseArchive = vi.fn();
  appleRunnerTestHost.update({
    readHostCpuArchSync: () => scenario.arch ?? 'arm64',
    extractRunnerReleaseArchive,
  });
  const fetch = vi.fn('reply' in scenario ? scenario.reply : undefined);
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await expect(
    resolveReleasedXctestrunArtifact({
      derived,
      expectedCacheMetadata: {
        ...expectedCacheMetadata,
        xcodeVersion: scenario.xcodeVersion ?? expectedCacheMetadata.xcodeVersion,
      },
      options: {},
      assertAdmitted: () => {},
    }),
  ).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(scenario.calls);
  expect(extractRunnerReleaseArchive).not.toHaveBeenCalled();
  expect(fs.readdirSync(derived)).toEqual([]);
});

it.each([
  { xcodeVersion: '27.1', xcodeBuildVersion: '27A9275', stem: '0.21.44' },
  { xcodeVersion: '26.2', xcodeBuildVersion: '17C52', stem: '0.21.44-17C52' },
])('asks only for the asset of Xcode $xcodeVersion', async ({ stem, ...xcode }) => {
  appleRunnerTestHost.update({ readHostCpuArchSync: () => 'arm64' });
  const fetch = vi.fn(async (_url: string) => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await resolveReleasedXctestrunArtifact({
    derived: await makeScratchDir(),
    expectedCacheMetadata: { ...expectedCacheMetadata, ...xcode },
    options: {},
    assertAdmitted: () => {},
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    `https://github.com/callstack/agent-device/releases/download/v0.21.44/agent-device-ios-local-runner-${stem}.manifest.json`,
  ]);
});

it('cancels a stalled archive download with its request', async () => {
  const derived = await makeScratchDir();
  appleRunnerTestHost.update({ readHostCpuArchSync: () => 'arm64' });
  const owner = new AbortController();
  const canceled = new Error('canceled');
  const fetch = vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
    if (url.endsWith('.manifest.json')) {
      return Response.json({
        ...expectedCacheMetadata,
        version: expectedCacheMetadata.packageVersion,
        architecture: 'arm64',
        sha256: 'a'.repeat(64),
        xctestrun: 'runner.xctestrun',
      });
    }
    const stalled = new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });
    owner.abort(canceled);
    return stalled;
  });
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await expect(
    resolveReleasedXctestrunArtifact({
      derived,
      expectedCacheMetadata,
      options: { budget: { signal: owner.signal } },
      assertAdmitted: () => {},
    }),
  ).rejects.toBe(canceled);
  expect(fs.readdirSync(derived)).toEqual([]);
});

it.each([
  { stalled: 'manifest', limitMs: 2_500, calls: 1 },
  { stalled: 'archive', limitMs: 15_000, calls: 2 },
])('gives up on a stalled $stalled after $limitMs ms', async ({ stalled, limitMs, calls }) => {
  const derived = await makeScratchDir();
  const extractRunnerReleaseArchive = vi.fn();
  appleRunnerTestHost.update({ readHostCpuArchSync: () => 'arm64', extractRunnerReleaseArchive });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  // Fake timers do not drive the native AbortSignal.timeout.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return timeout.signal;
  });
  const stallStarted = Promise.withResolvers<void>();
  const fetch = vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
    if (stalled === 'archive' && url.endsWith('.manifest.json')) {
      return Response.json({
        ...expectedCacheMetadata,
        version: expectedCacheMetadata.packageVersion,
        architecture: 'arm64',
        sha256: 'a'.repeat(64),
        xctestrun: 'runner.xctestrun',
      });
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        signal.addEventListener('abort', () => controller.error(signal.reason));
        stallStarted.resolve();
      },
    });
    return new Response(body);
  });
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const owner = new AbortController();
  const settled = vi.fn();
  const result = resolveReleasedXctestrunArtifact({
    derived,
    expectedCacheMetadata,
    options: { budget: { signal: owner.signal } },
    assertAdmitted: () => {},
  }).finally(settled);
  await stallStarted.promise;
  await vi.advanceTimersByTimeAsync(limitMs - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  await expect(result).resolves.toBeNull();
  expect(owner.signal.aborted).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(extractRunnerReleaseArchive).not.toHaveBeenCalled();
  expect(fs.readdirSync(derived)).toEqual([]);
});
