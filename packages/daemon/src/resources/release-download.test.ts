import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import type { DeviceLease, ProviderLeaseRelease } from '@agent-device/contracts/device';
import type { CloudArtifactsResult } from '@agent-device/contracts/observability';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import * as gzipTar from '@agent-device/host-kit/gzip-tar';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { trackTestArtifact } from '../__tests__/support/track-test-artifact.ts';
import {
  cleanupDownloadableArtifact,
  listDownloadableArtifacts,
  openDownloadableArtifact,
} from './artifact-tracking.ts';
import { attachReleaseDownload, registerReleaseDownload } from './release-download.ts';

const LEASE: DeviceLease = {
  leaseId: 'a'.repeat(32),
  tenantId: 'tenant-a',
  runId: 'run-a',
  backend: 'ios-instance',
  leaseProvider: 'fake-cloud',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
};
const OWNER = { tenantId: LEASE.tenantId, leaseId: LEASE.leaseId };
const HAR = '{"log":{"entries":[]}}';

type Write = NonNullable<ProviderLeaseRelease['download']>['write'];

function release(write: Write): ProviderLeaseRelease {
  return {
    release: 'confirmed',
    provider: { cloudArtifacts: networkResult() },
    download: { kind: 'network', fileName: 'network.har', write },
  };
}

function networkResult(): CloudArtifactsResult {
  return {
    provider: 'fake-cloud',
    status: 'ready',
    cloudArtifacts: [
      { provider: 'fake-cloud', kind: 'network', name: 'HAR', url: '/state/lease.har' },
    ],
  };
}

const writeHar: Write = async (destination) => await fs.promises.writeFile(destination, HAR);

afterEach(() => vi.useRealTimers());

test('a released HAR downloads for the lease and tenant that produced it, and for no other', async () => {
  const outcome = await registerReleaseDownload(LEASE, release(writeHar));

  const artifact = outcome.provider?.cloudArtifacts?.cloudArtifacts[0];
  expect(artifact?.url).toBe('/state/lease.har');
  const id = artifact?.artifactId ?? '';
  expect(await listDownloadableArtifacts(OWNER, process.env)).toMatchObject([
    { id, artifactType: 'network', filename: 'network.har', sizeBytes: HAR.length },
  ]);
  for (const reader of [
    { ...OWNER, tenantId: 'tenant-b' },
    { tenantId: OWNER.tenantId },
    { ...OWNER, leaseId: 'b'.repeat(32) },
  ]) {
    expect(await listDownloadableArtifacts(reader, process.env)).toEqual([]);
    await expect(openDownloadableArtifact(id, reader, process.env)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(await attachReleaseDownload(networkResult(), reader, process.env)).toEqual(
      networkResult(),
    );
  }
  const listed = await attachReleaseDownload(networkResult(), OWNER, process.env);
  expect(listed.cloudArtifacts[0]?.artifactId).toBe(id);
  const opened = await openDownloadableArtifact(id, OWNER, process.env);
  expect(Buffer.concat(await opened.stream.toArray()).toString()).toBe(HAR);
  opened.release();
});

test('two callers that joined one release share its download', async () => {
  const outcome = release(vi.fn(writeHar));
  const lease = { ...LEASE, leaseId: 'c'.repeat(32) };

  const [first, second] = await Promise.all([
    registerReleaseDownload(lease, outcome),
    registerReleaseDownload(lease, outcome),
  ]);

  expect(first).toBe(second);
  expect(outcome.download?.write).toHaveBeenCalledOnce();
});

test('a failed write leaves no file and no download, and the release stays confirmed', async () => {
  let destination = '';
  const lease = { ...LEASE, leaseId: 'd'.repeat(32) };

  const outcome = await registerReleaseDownload(
    lease,
    release(async (path) => {
      destination = path;
      fs.writeFileSync(path, '{"log":');
      throw new Error('disk full');
    }),
  );

  expect(outcome.release).toBe('confirmed');
  expect(outcome.provider?.cloudArtifacts).toEqual({
    ...networkResult(),
    message: 'No download was prepared: disk full',
  });
  expect(destination).not.toBe('');
  expect(fs.existsSync(destination)).toBe(false);
  expect(
    await listDownloadableArtifacts({ ...OWNER, leaseId: lease.leaseId }, process.env),
  ).toEqual([]);
});

test('a write that never answers does not hold the release', async () => {
  vi.useFakeTimers();
  let destination = '';
  let signal: AbortSignal | undefined;
  const outcome = registerReleaseDownload(
    { ...LEASE, leaseId: 'e'.repeat(32) },
    release(async (path, writeSignal) => {
      destination = path;
      signal = writeSignal;
      await new Promise(() => {});
    }),
  );

  await vi.advanceTimersByTimeAsync(20_000);

  expect((await outcome).provider?.cloudArtifacts?.message).toBe(
    'No download was prepared: it took longer than 20 seconds',
  );
  expect(signal?.aborted).toBe(true);
  expect(fs.existsSync(destination)).toBe(false);
});

test('a release without a file is answered as it came', async () => {
  const outcome: ProviderLeaseRelease = { release: 'confirmed', provider: { id: 'x' } };
  expect(await registerReleaseDownload(LEASE, outcome)).toBe(outcome);
});

test('cloud lookup leaves an unleased trace for full inventory and attaches the first live HAR', async () => {
  await createRuntimeStateHandle().run(async () => {
    const trace = trackTestArtifact({
      tenantId: OWNER.tenantId,
      artifactPath: mkdtempForTestSync('release-trace-'),
      artifactType: 'performance',
    });
    const pack = vi.spyOn(gzipTar, 'packGzipTar');
    const ids = [trace];
    try {
      expect(await attachReleaseDownload(networkResult(), OWNER, process.env)).toEqual(
        networkResult(),
      );
      let missing = '';
      await registerReleaseDownload(
        LEASE,
        release(async (destination) => {
          missing = destination;
          await fs.promises.writeFile(destination, HAR);
        }),
      );
      fs.unlinkSync(missing);
      for (let i = 0; i < 2; i++) {
        const outcome = await registerReleaseDownload(LEASE, release(writeHar));
        const id = outcome.provider?.cloudArtifacts?.cloudArtifacts[0]?.artifactId;
        ids.push(id ?? '');
      }
      const listed = await attachReleaseDownload(networkResult(), OWNER, process.env);
      expect(listed.cloudArtifacts[0]?.artifactId).toBe(ids[1]);
      expect(pack.mock.calls.length).toBe(0);

      const inventory = await listDownloadableArtifacts(OWNER, process.env);
      expect(inventory.map(({ id }) => id)).toEqual(ids);
      expect(pack.mock.calls.length).toBe(1);
    } finally {
      pack.mockRestore();
      ids.forEach(cleanupDownloadableArtifact);
    }
  });
});
