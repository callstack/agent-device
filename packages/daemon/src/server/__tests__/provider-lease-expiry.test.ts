import { finishTestLease } from '../../__tests__/support/finish-test-lease.ts';
import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { createExpiredProviderLeaseReleaser } from '../provider-lease-expiry.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { leaseReleaseRequestFor } from '../../resources/lease-registry-scope.ts';
import type { DeviceLease, ProviderLeaseRelease } from '@agent-device/contracts/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import path from 'node:path';
import { withDaemonDiagnosticsScope } from '@agent-device/daemon-contracts/daemon-diagnostics-scope';

test('retries an expired live-only provider lease release after a transient failure', async () => {
  vi.useFakeTimers();
  let now = 1_000;
  const leaseRegistry = new LeaseRegistry({
    defaultLeaseTtlMs: 10,
    minLeaseTtlMs: 1,
    now: () => now,
  });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const release = vi
    .fn<(lease: DeviceLease) => Promise<ProviderLeaseRelease>>()
    .mockRejectedValueOnce(new Error('temporary provider outage'))
    .mockResolvedValueOnce({ release: 'confirmed', provider: { limrunInstanceId: 'instance-1' } });
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release },
    providerRuntimeIds: ['browserstack'],
    retryDelayMs: 10,
  });

  try {
    now = 1_011;
    const expiredLease = leaseRegistry.consumeExpiredLease(lease.leaseId);
    expect(expiredLease).toEqual(lease);
    await releaser.release(expiredLease!);
    expect(release).toHaveBeenCalledTimes(1);
    expect(leaseRegistry.listActiveLeases()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith(lease);
  } finally {
    releaser.shutdown();
    vi.useRealTimers();
  }
});

test('a timer-driven retry whose diagnostics scope rejects leaves no unhandled rejection', async () => {
  vi.useFakeTimers();
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  // A plain function: a `vi.fn` mock observes its own result and would mark the rejection handled.
  let scopeCalls = 0;
  const withinDiagnosticsScope = async () => {
    scopeCalls += 1;
    throw new Error('daemon log is unwritable');
  };
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release: vi.fn().mockRejectedValue(new Error('provider outage')) },
    providerRuntimeIds: ['browserstack'],
    retryDelayMs: 10,
    withinDiagnosticsScope,
  });

  try {
    await releaser.release(lease);
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(scopeCalls).toBeGreaterThan(0);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
    releaser.shutdown();
    vi.useRealTimers();
  }
});

test('a timer-driven release retry records its diagnostics in the daemon scope', async () => {
  vi.useFakeTimers();
  const logPath = path.join(mkdtempForTestSync('agent-device-expiry-retry-scope-'), 'daemon.log');
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const release = vi
    .fn<(lease: DeviceLease) => Promise<ProviderLeaseRelease>>()
    .mockRejectedValue(new Error('provider outage'));
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release },
    providerRuntimeIds: ['browserstack'],
    retryDelayMs: 10,
    withinDiagnosticsScope: async (run) => await withDaemonDiagnosticsScope({ logPath }, run),
  });

  try {
    // The first attempt runs outside any scope, as an expiry sweep did before it had one.
    await releaser.release(lease);
    expect(fs.existsSync(logPath)).toBe(false);

    await vi.advanceTimersByTimeAsync(10);

    expect(release).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(logPath, 'utf8')).toMatch(
      /"phase":"provider_lease_expiry_retry_scheduled"/,
    );
  } finally {
    releaser.shutdown();
    vi.useRealTimers();
  }
});

test('retries a persisted expired provider lease after daemon restart', async () => {
  const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'limrun',
  });
  const release = vi
    .fn<(lease: DeviceLease) => Promise<ProviderLeaseRelease>>()
    .mockRejectedValueOnce(new Error('temporary provider outage'))
    .mockResolvedValueOnce({ release: 'confirmed', provider: { limrunInstanceId: 'instance-1' } });
  const options = {
    recoverExpiredLease: async (expiredLease: typeof lease) => {
      await release(expiredLease);
    },
    stateDir,
    recoverableProviderIds: ['limrun'],
  };
  const firstDaemon = createExpiredProviderLeaseReleaser(options);

  try {
    await firstDaemon.release(lease);
    expect(release).toHaveBeenCalledTimes(1);
    firstDaemon.shutdown();

    const registry = new LeaseRegistry();
    const daemonWithoutLimrun = createExpiredProviderLeaseReleaser({
      ...options,
      recoverableProviderIds: [],
      onRecovered: (lease) =>
        registry.beginLeaseEnd(lease, { sessionsSettled: true, providerRelease: 'pending' }),
      onReleaseUnknown: (lease, reason) => registry.markLeaseReleaseUnknown(lease.leaseId, reason),
    });
    await daemonWithoutLimrun.recoverInherited();
    expect(() =>
      registry.allocateLease({
        tenantId: lease.tenantId,
        runId: lease.runId,
        leaseProvider: lease.leaseProvider,
      }),
    ).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({
          releaseStatus: 'unknown',
          releaseReason: 'provider-runtime-unavailable',
        }),
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);
    daemonWithoutLimrun.shutdown();

    const restartedDaemon = createExpiredProviderLeaseReleaser(options);
    await restartedDaemon.recoverInherited();
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith(lease);
    restartedDaemon.shutdown();
  } finally {
    firstDaemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('does not release until the expired lease record is durable', async () => {
  const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'limrun',
  });
  const recoverExpiredLease = vi.fn(async () => undefined);
  const releaser = createExpiredProviderLeaseReleaser({
    recoverExpiredLease,
    stateDir,
    recoverableProviderIds: ['limrun'],
    retryDelayMs: 60_000,
  });
  const writeFile = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw new Error('disk full');
  });

  try {
    await releaser.release(lease);
    expect(recoverExpiredLease).not.toHaveBeenCalled();

    writeFile.mockRestore();
    await releaser.retryPending();
    expect(recoverExpiredLease).toHaveBeenCalledWith(lease);
  } finally {
    writeFile.mockRestore();
    releaser.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test.each(['timer', 'drain', 'shutdown', 'persistent failure'] as const)(
  '%s retires a stale recovery record after provider confirmation',
  async (retry) => {
    vi.useFakeTimers();
    const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
    const recordPath = path.join(stateDir, 'expired-provider-leases.json');
    const lease = new LeaseRegistry().allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseProvider: 'limrun',
    });
    const removeFile = fs.rmSync;
    const remove = vi.spyOn(fs, 'rmSync');
    const recoverExpiredLease = vi.fn(async () => {
      remove.mockImplementation((file, options) => {
        if (file === recordPath) throw new Error('temporary disk failure');
        removeFile(file, options);
      });
    });
    const releaser = createExpiredProviderLeaseReleaser({
      recoverExpiredLease,
      stateDir,
      recoverableProviderIds: ['limrun'],
      retryDelayMs: 10,
    });

    try {
      releaser.beginShutdown();
      await expect(releaser.release(lease)).resolves.toEqual({ status: 'released' });
      expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).leases).toEqual([lease]);

      if (retry === 'persistent failure') {
        await vi.advanceTimersByTimeAsync(10);
        expect(fs.existsSync(recordPath)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
      if (retry !== 'shutdown') remove.mockRestore();
      if (retry === 'timer') {
        await vi.advanceTimersByTimeAsync(10);
        expect(fs.existsSync(recordPath)).toBe(false);
      }
      expect(await releaser.drain(10)).toEqual({ pending: [], unknown: [], released: [lease] });
      expect(fs.existsSync(recordPath)).toBe(retry === 'shutdown');

      remove.mockRestore();
      releaser.shutdown();
      expect(fs.existsSync(recordPath)).toBe(false);
      expect(recoverExpiredLease).toHaveBeenCalledExactlyOnceWith(lease);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      remove.mockRestore();
      releaser.shutdown();
      vi.useRealTimers();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  },
);

test.each(['before handoff', 'after handoff'] as const)(
  'a recovery confirmation %s cannot leave disk work running past registration',
  async (confirmation) => {
    vi.useFakeTimers();
    const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
    const recordPath = path.join(stateDir, 'expired-provider-leases.json');
    const lease = new LeaseRegistry().allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseProvider: 'limrun',
    });
    const release = Promise.withResolvers<void>();
    const recoverExpiredLease = vi.fn(() => release.promise);
    const releaser = createExpiredProviderLeaseReleaser({
      recoverExpiredLease,
      stateDir,
      recoverableProviderIds: ['limrun'],
      retryDelayMs: 10,
    });

    try {
      releaser.beginShutdown();
      const admitted = releaser.release(lease);
      const drained = releaser.drain(10);
      await vi.advanceTimersByTimeAsync(10);
      expect(await drained).toEqual({ pending: [lease], unknown: [lease], released: [] });
      releaser.shutdown();

      if (confirmation === 'before handoff') {
        const removeFile = fs.rmSync;
        const remove = vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
          if (file === recordPath) throw new Error('temporary disk failure');
          removeFile(file, options);
        });
        try {
          release.resolve();
          await expect(admitted).resolves.toEqual({ status: 'released' });
          expect(fs.existsSync(recordPath)).toBe(true);
        } finally {
          remove.mockRestore();
        }
        releaser.finishPersistence({ retainRegistration: false });
        expect(fs.existsSync(recordPath)).toBe(false);
      } else {
        releaser.finishPersistence({ retainRegistration: false });
        const inheritedRecord = fs.readFileSync(recordPath, 'utf8');
        release.resolve();
        await expect(admitted).resolves.toEqual({ status: 'released' });
        expect(fs.readFileSync(recordPath, 'utf8')).toBe(inheritedRecord);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(recoverExpiredLease).toHaveBeenCalledExactlyOnceWith(lease);
    } finally {
      releaser.shutdown();
      release.resolve();
      vi.useRealTimers();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  },
);

test('shutdown drain reports releases completed before and during its final retry', async () => {
  const leaseRegistry = new LeaseRegistry();
  const releasedBeforeShutdown = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-0',
    leaseProvider: 'browserstack',
  });
  const releasedDuringShutdown = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const lease = leaseRegistry.allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-2',
    leaseProvider: 'browserstack',
  });
  const release = vi
    .fn()
    .mockResolvedValueOnce({ release: 'confirmed' })
    .mockRejectedValueOnce(new Error('temporary outage'))
    .mockResolvedValue({ release: 'confirmed' });
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release },
    providerRuntimeIds: ['browserstack'],
  });

  try {
    await expect(releaser.release(releasedBeforeShutdown)).resolves.toEqual({ status: 'released' });
    releaser.beginShutdown();
    // This one's first attempt fails, so the releaser keeps it and the drain retries it.
    await expect(releaser.release(releasedDuringShutdown)).resolves.toEqual({ status: 'retrying' });
    await expect(releaser.release(lease)).resolves.toEqual({ status: 'released' });
    const drained = await releaser.drain(10);

    expect(release).toHaveBeenCalledTimes(4);
    expect(release).toHaveBeenCalledWith(lease);
    expect(drained.released).toHaveLength(2);
    expect(drained.released).toEqual(expect.arrayContaining([releasedDuringShutdown, lease]));
    expect(drained.pending).toEqual([]);
  } finally {
    releaser.shutdown();
  }
});

test('shutdown drain retries retirement when a provider stop confirms during its wait', async () => {
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const release = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary outage'))
    .mockResolvedValueOnce({ release: 'confirmed' });
  const onReleased = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release },
    providerRuntimeIds: ['browserstack'],
    onReleased,
  });

  try {
    await expect(releaser.release(lease)).resolves.toEqual({ status: 'retrying' });
    releaser.beginShutdown();
    await expect(releaser.drain(2_000)).resolves.toEqual({
      pending: [],
      unknown: [],
      released: [lease],
    });
    expect(release).toHaveBeenCalledTimes(2);
    expect(onReleased).toHaveBeenCalledTimes(2);
  } finally {
    releaser.shutdown();
  }
});

test('a shutdown drain that settles inside its budget leaves no deadline timer behind', async () => {
  vi.useFakeTimers();
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release: vi.fn().mockResolvedValue({}) },
    providerRuntimeIds: ['browserstack'],
  });

  try {
    releaser.beginShutdown();
    await expect(releaser.drain(2_000)).resolves.toEqual({
      pending: [],
      unknown: [],
      released: [],
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaser.shutdown();
    vi.useRealTimers();
  }
});

test('a shutdown drain reports its result when a pending release fails inside the budget', async () => {
  const lease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release: vi.fn().mockRejectedValue(new Error('provider down')) },
    providerRuntimeIds: ['browserstack'],
  });

  try {
    releaser.beginShutdown();
    await expect(releaser.release(lease)).resolves.toEqual({ status: 'retrying' });
    // The drain's retry hits the failing provider inside the budget. A failed release is a
    // pending release: drain resolves its report, it never throws past the bounded window.
    await expect(releaser.drain(2_000)).resolves.toMatchObject({
      pending: [lease],
      released: [],
    });
  } finally {
    releaser.shutdown();
  }
});

test('a daemon killed while holding a provider lease recovers it on restart', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const options = { recoverExpiredLease, stateDir, recoverableProviderIds: ['revyl'] };
  const killedDaemon = createExpiredProviderLeaseReleaser(options);
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => killedDaemon.recordLiveLeases(leases),
  });
  try {
    const held = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    const unprovable = registry.allocateLease({
      tenantId: 't',
      runId: 'run-2',
      leaseProvider: 'browserstack',
    });
    // The process dies here: no release, no expiry, nothing drained.
    killedDaemon.shutdown();

    const restartedDaemon = createExpiredProviderLeaseReleaser(options);
    const startupDiagnostics: { phase: string; data: Record<string, unknown> }[] = [];
    await restartedDaemon.recoverInherited((diagnostic) => startupDiagnostics.push(diagnostic));
    expect(startupDiagnostics).toEqual([
      expect.objectContaining({
        phase: 'provider_lease_orphans_adopted',
        data: { leaseIds: [held.leaseId, unprovable.leaseId] },
      }),
      expect.objectContaining({
        phase: 'provider_lease_release_refused',
        data: expect.objectContaining({ leaseId: unprovable.leaseId, releaseStatus: 'unknown' }),
      }),
    ]);
    expect(recoverExpiredLease.mock.calls.map(([lease]) => lease.leaseId)).toEqual([held.leaseId]);
    expect(fs.existsSync(`${stateDir}/live-provider-leases.json`)).toBe(false);
    restartedDaemon.shutdown();

    // Recovered once means recovered: the next daemon inherits nothing.
    const thirdDaemon = createExpiredProviderLeaseReleaser(options);
    await thirdDaemon.recoverInherited();
    expect(recoverExpiredLease).toHaveBeenCalledTimes(1);
    thirdDaemon.shutdown();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('restart recovers a lease in both records once using the expired record', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const live = new LeaseRegistry().allocateLease({
    tenantId: 't',
    runId: 'run-1',
    leaseProvider: 'revyl',
  });
  const expired = { ...live, expiresAt: live.expiresAt + 1_000 };
  const journalPath = path.join(stateDir, 'live-provider-leases.json');
  const expiredPath = path.join(stateDir, 'expired-provider-leases.json');
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const restartedDaemon = createExpiredProviderLeaseReleaser({
    recoverExpiredLease,
    stateDir,
    recoverableProviderIds: ['revyl'],
  });

  try {
    fs.writeFileSync(journalPath, JSON.stringify({ version: 1, leases: [live] }));
    fs.writeFileSync(expiredPath, JSON.stringify({ version: 1, leases: [expired] }));

    await restartedDaemon.recoverInherited();

    expect(recoverExpiredLease.mock.calls).toEqual([[expired]]);
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.existsSync(expiredPath)).toBe(false);
  } finally {
    restartedDaemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a provider lease released before the daemon stops is not recovered again', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const options = { recoverExpiredLease, stateDir, recoverableProviderIds: ['revyl'] };
  const daemon = createExpiredProviderLeaseReleaser(options);
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => daemon.recordLiveLeases(leases),
  });
  try {
    const lease = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    finishTestLease(registry, leaseReleaseRequestFor(lease));
    daemon.shutdown();

    const restartedDaemon = createExpiredProviderLeaseReleaser(options);
    await restartedDaemon.recoverInherited();
    expect(recoverExpiredLease).not.toHaveBeenCalled();
    restartedDaemon.shutdown();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('an expired lease stays journaled until its expired record is durable', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  // A directory where the expired record goes makes every write of it fail.
  fs.mkdirSync(`${stateDir}/expired-provider-leases.json`);
  let now = 1_000;
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const daemon = createExpiredProviderLeaseReleaser({
    recoverExpiredLease,
    stateDir,
    recoverableProviderIds: ['revyl'],
  });
  const registry = new LeaseRegistry({
    defaultLeaseTtlMs: 10,
    minLeaseTtlMs: 1,
    now: () => now,
    onLeaseExpired: (lease) => void daemon.release(lease),
    onProviderLeasesChanged: (leases) => daemon.recordLiveLeases(leases),
  });
  try {
    const lease = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    now = 1_011;
    registry.consumeExpiredLease(lease.leaseId);

    const journal = JSON.parse(fs.readFileSync(`${stateDir}/live-provider-leases.json`, 'utf8'));
    expect(journal.leases.map((entry: DeviceLease) => entry.leaseId)).toEqual([lease.leaseId]);
    expect(recoverExpiredLease).not.toHaveBeenCalled();
  } finally {
    daemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a journal write that fails is retried with the latest leases', async () => {
  vi.useFakeTimers();
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const journalPath = `${stateDir}/live-provider-leases.json`;
  fs.mkdirSync(journalPath);
  const daemon = createExpiredProviderLeaseReleaser({
    recoverExpiredLease: async () => undefined,
    stateDir,
    recoverableProviderIds: ['revyl'],
    retryDelayMs: 10,
  });
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => daemon.recordLiveLeases(leases),
  });
  try {
    const first = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    // A second lease arrives while writes still fail, so the retry must write the latest set.
    const second = registry.allocateLease({
      tenantId: 't',
      runId: 'run-2',
      leaseProvider: 'revyl',
    });
    expect(fs.statSync(journalPath).isDirectory()).toBe(true);

    fs.rmdirSync(journalPath);
    await vi.advanceTimersByTimeAsync(10);
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(journal.leases.map((entry: DeviceLease) => entry.leaseId).sort()).toEqual(
      [first.leaseId, second.leaseId].sort(),
    );
  } finally {
    daemon.shutdown();
    vi.useRealTimers();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('shutdown makes the journal write a pending retry still owed', async () => {
  vi.useFakeTimers();
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const journalPath = `${stateDir}/live-provider-leases.json`;
  fs.mkdirSync(journalPath);
  const daemon = createExpiredProviderLeaseReleaser({
    recoverExpiredLease: async () => undefined,
    stateDir,
    recoverableProviderIds: ['revyl'],
    retryDelayMs: 60_000,
  });
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => daemon.recordLiveLeases(leases),
  });
  try {
    const lease = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    fs.rmdirSync(journalPath);
    // The retry is a minute away; shutdown must not leave the journal unwritten until then.
    daemon.shutdown();
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(journal.leases.map((entry: DeviceLease) => entry.leaseId)).toEqual([lease.leaseId]);
  } finally {
    vi.useRealTimers();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('adopted leases whose record is not durable stay journaled through later journal writes', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const options = {
    recoverExpiredLease: async () => undefined,
    stateDir,
    recoverableProviderIds: ['revyl'],
  };
  const killedDaemon = createExpiredProviderLeaseReleaser(options);
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => killedDaemon.recordLiveLeases(leases),
  });
  const orphan = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
  killedDaemon.shutdown();
  // The expired record cannot be written, so adoption keeps the leases only in memory and the journal.
  fs.mkdirSync(`${stateDir}/expired-provider-leases.json`);
  const restarted = createExpiredProviderLeaseReleaser({
    ...options,
    recoverExpiredLease: () => new Promise<void>(() => {}),
  });
  try {
    void restarted.recoverInherited();
    // The new daemon's registry is empty, so this journal write has no live leases of its own.
    restarted.recordLiveLeases([]);
    const journal = JSON.parse(fs.readFileSync(`${stateDir}/live-provider-leases.json`, 'utf8'));
    expect(journal.leases.map((entry: DeviceLease) => entry.leaseId)).toEqual([orphan.leaseId]);
  } finally {
    restarted.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a daemon refused the registration leaves the live journal byte-identical and recovers nothing', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const options = { recoverExpiredLease, stateDir, recoverableProviderIds: ['revyl'] };
  const runningDaemon = createExpiredProviderLeaseReleaser(options);
  const registry = new LeaseRegistry({
    onProviderLeasesChanged: (leases) => runningDaemon.recordLiveLeases(leases),
  });
  try {
    registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    const journalBefore = fs.readFileSync(`${stateDir}/live-provider-leases.json`);
    // A second daemon on the same state directory is built, then refused the registration: it never
    // reaches `recoverInherited`, and nothing it does before that may touch the live daemon's records.
    const refusedDaemon = createExpiredProviderLeaseReleaser(options);
    await refusedDaemon.retryPending();
    refusedDaemon.shutdown();

    expect(recoverExpiredLease).not.toHaveBeenCalled();
    expect(fs.readFileSync(`${stateDir}/live-provider-leases.json`)).toEqual(journalBefore);
    expect(fs.existsSync(`${stateDir}/expired-provider-leases.json`)).toBe(false);
  } finally {
    runningDaemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon startup recovers inherited lease records only after it holds the registration', () => {
  const source = fs.readFileSync(new URL('../http/daemon-runtime.ts', import.meta.url), 'utf8');
  const acquired = source.indexOf(
    'const registration = attachmentRegistration ?? (await acquireRegistration());',
  );
  const recovery = source.indexOf('.recoverInherited(');

  expect(acquired).toBeGreaterThanOrEqual(0);
  expect(recovery).toBeGreaterThan(acquired);
  expect(source.indexOf('expiredProviderLeaseReleaser.retryPending()')).toBe(-1);
});

test.each(['success', 'failure'])(
  'a release that reports %s after registration handoff leaves the record and callbacks alone',
  async (result) => {
    vi.useFakeTimers();
    const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
    const lease = new LeaseRegistry().allocateLease({
      tenantId: 'tenant-a',
      runId: 'run-1',
      leaseProvider: 'limrun',
    });
    let finishHeldRelease!: () => void;
    const recoverExpiredLease = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          finishHeldRelease = () =>
            result === 'success' ? resolve() : reject(new Error('provider plugin disposed'));
        }),
    );
    const onReleased = vi.fn();
    const onReleaseUnknown = vi.fn();
    const releaser = createExpiredProviderLeaseReleaser({
      recoverExpiredLease,
      stateDir,
      recoverableProviderIds: ['limrun'],
      retryDelayMs: 1_000,
      onReleased,
      onReleaseUnknown,
    });

    try {
      releaser.beginShutdown();
      // The provider call is still in flight when the drain budget runs out, so its outcome is unknown.
      const admitted = releaser.release(lease);
      const drained = releaser.drain(10);
      await vi.advanceTimersByTimeAsync(10);
      expect(await drained).toEqual({ pending: [lease], unknown: [lease], released: [] });
      expect(recoverExpiredLease).toHaveBeenCalledTimes(1);

      releaser.finishPersistence({ retainRegistration: false });
      finishHeldRelease();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(recoverExpiredLease).toHaveBeenCalledTimes(1);
      expect(onReleased).not.toHaveBeenCalled();
      expect(onReleaseUnknown).not.toHaveBeenCalled();
      // Nothing is armed to call the provider again, and nothing is armed to write a lease record.
      expect(vi.getTimerCount()).toBe(0);
      const record = JSON.parse(
        fs.readFileSync(`${stateDir}/expired-provider-leases.json`, 'utf8'),
      ) as { leases: DeviceLease[] };
      expect(record.leases.map((entry) => entry.leaseId)).toEqual([lease.leaseId]);
      await expect(admitted).resolves.toEqual(
        result === 'success'
          ? { status: 'released' }
          : { status: 'refused', reason: 'closed', durable: true },
      );
    } finally {
      releaser.shutdown();
      vi.useRealTimers();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  },
);

test('release after shutdown starts no provider call and retries nothing', async () => {
  vi.useFakeTimers();
  const stateDir = mkdtempForTestSync('agent-device-expired-provider-lease-');
  const liveOnlyLease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-1',
    leaseProvider: 'browserstack',
  });
  const recoverableLease = new LeaseRegistry().allocateLease({
    tenantId: 'tenant-a',
    runId: 'run-2',
    leaseProvider: 'limrun',
  });
  const release = vi.fn(async (_lease: DeviceLease) => ({ release: 'confirmed' as const }));
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const releaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: { release },
    providerRuntimeIds: ['browserstack'],
    recoverExpiredLease,
    stateDir,
    recoverableProviderIds: ['limrun'],
    retryDelayMs: 10,
  });

  try {
    releaser.shutdown();
    await expect(releaser.release(liveOnlyLease)).resolves.toEqual({
      status: 'refused',
      reason: 'closed',
      durable: false,
    });
    await expect(releaser.release(recoverableLease)).resolves.toEqual({
      status: 'refused',
      reason: 'closed',
      durable: false,
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(release).not.toHaveBeenCalled();
    expect(recoverExpiredLease).not.toHaveBeenCalled();
    expect(fs.existsSync(`${stateDir}/expired-provider-leases.json`)).toBe(false);
  } finally {
    releaser.shutdown();
    vi.useRealTimers();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a lease that expires after shutdown is still recovered by the next daemon', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  let now = 1_000;
  const recoverExpiredLease = vi.fn(async (_lease: DeviceLease) => undefined);
  const options = { recoverExpiredLease, stateDir, recoverableProviderIds: ['revyl'] };
  const daemon = createExpiredProviderLeaseReleaser(options);
  const registry = new LeaseRegistry({
    defaultLeaseTtlMs: 10,
    minLeaseTtlMs: 1,
    now: () => now,
    onLeaseExpired: (lease) => void daemon.release(lease),
    onProviderLeasesChanged: (leases) => daemon.recordLiveLeases(leases),
  });

  try {
    const lease = registry.allocateLease({ tenantId: 't', runId: 'run-1', leaseProvider: 'revyl' });
    daemon.shutdown();
    // An abandoned request let this lease expire once this daemon had stopped releasing.
    now = 1_011;
    registry.consumeExpiredLease(lease.leaseId);

    expect(recoverExpiredLease).not.toHaveBeenCalled();

    const restartedDaemon = createExpiredProviderLeaseReleaser(options);
    await restartedDaemon.recoverInherited();
    expect(recoverExpiredLease).toHaveBeenCalledWith(lease);
    restartedDaemon.shutdown();
  } finally {
    daemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('an unreadable live journal is reported with its path and left on disk', async () => {
  const stateDir = mkdtempForTestSync('agent-device-live-provider-lease-');
  const journalPath = `${stateDir}/live-provider-leases.json`;
  fs.writeFileSync(journalPath, JSON.stringify({ version: 99, leases: [] }));
  const recoverExpiredLease = vi.fn(async () => undefined);
  const daemon = createExpiredProviderLeaseReleaser({
    recoverExpiredLease,
    stateDir,
    recoverableProviderIds: ['revyl'],
  });
  try {
    const startupDiagnostics: { phase: string; resourcePath: string }[] = [];
    await daemon.recoverInherited((diagnostic) => startupDiagnostics.push(diagnostic));

    expect(startupDiagnostics).toEqual([
      expect.objectContaining({
        phase: 'provider_lease_record_read_failed',
        resourcePath: journalPath,
      }),
    ]);
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(recoverExpiredLease).not.toHaveBeenCalled();
  } finally {
    daemon.shutdown();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
