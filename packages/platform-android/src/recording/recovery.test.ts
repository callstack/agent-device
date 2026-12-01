import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { androidRecordingDevice, recordingHost, recordingInput } from './fixtures.ts';
import { bindAndroidScreenRecordingRuntime } from './runtime.ts';

const bind = async (host: ReturnType<typeof recordingHost>, signal: AbortSignal) =>
  await bindAndroidScreenRecordingRuntime({
    host,
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal,
  });

const start = async (overrides: Record<string, unknown>) =>
  await bind(recordingHost(overrides), new AbortController().signal);

test('reattaches complete matching evidence and refuses fence, session, or device changes', async () => {
  let manifest = '';
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
  });
  const started = await runtime.screenRecordingStart({
    ...recordingInput(),
    outputPath: '/tmp/manifest-name.mp4',
    clientOutputPath: '/client/manifest-name.mp4',
    scope: 'system',
    recordOnlySession: true,
    activeSessionApp: { bundleId: 'com.example.app', name: 'Example' },
    exportQuality: 'high',
    fps: 15,
  });
  const active = await runtime.screenRecordingReattach({ envelope: started.envelope });
  expect(active.status).toBe('active');
  if (active.status === 'active')
    expect(active.handle.inspect()).toMatchObject({
      outPath: '/tmp/manifest-name.mp4',
      clientOutPath: '/client/manifest-name.mp4',
      scope: 'system',
      recordOnlySession: true,
      exportQuality: 'high',
      fps: 15,
    });
  for (const envelope of [
    { ...started.envelope, fence: { token: 'other', generation: 2 } },
    { ...started.envelope, sessionId: 'other-session' },
    { ...started.envelope, device: { ...started.envelope.device, id: 'other-device' } },
  ]) {
    await expect(runtime.screenRecordingReattach({ envelope })).resolves.toMatchObject({
      status: 'unreattachable',
      reason: 'ownership-fence-lost',
    });
  }
});

test('reattaches an ended pid with an artifact as finishable recovery and reports the 180s warning', async () => {
  let manifest = '';
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    isRunning: async () => false,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const reattached = await runtime.screenRecordingReattach({ envelope: started.envelope });
  expect(reattached.status).toBe('active');
  if (reattached.status === 'active')
    await expect(reattached.handle.finish()).resolves.toMatchObject({
      status: 'completed',
      result: { warning: expect.stringContaining('likely after reaching the 180s platform limit') },
      cleanup: { status: 'cleaned' },
    });
});

test('keeps a recording finishable when a reattach cannot ask the device about its artifact', async () => {
  let manifest = '';
  let askedAfterStart = false;
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    isRunning: async () => false,
    // A device that will not answer the probe — adb dropped it, the shell never ran — has not said
    // its artifact is gone, so reattach may not declare the recording lost (ADR 0024 2.3).
    exists: async () => (askedAfterStart ? ('uncertain' as const) : true),
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  askedAfterStart = true;

  const reattached = await runtime.screenRecordingReattach({ envelope: started.envelope });
  expect(reattached.status).toBe('active');
  if (reattached.status !== 'active') return;
  // The recording is exported, and the removal nobody saw happen stays owed.
  await expect(reattached.handle.finish()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
});

test('discloses truncation when recovery proved the recorder gone before record stop', async () => {
  let manifest = '';
  const observations = ['ownership-lost', 'missing'] as const;
  let observation = 0;
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    inspect: async () => observations[Math.min(observation++, observations.length - 1)],
    stop: async () => 'uncertain' as const,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const reattached = await runtime.screenRecordingReattach({ envelope: started.envelope });
  expect(reattached.status).toBe('active');
  if (reattached.status === 'active')
    await expect(reattached.handle.finish()).resolves.toMatchObject({
      status: 'completed',
      result: { warning: expect.stringContaining('likely after reaching the 180s platform limit') },
    });
});

test('returns fenced native completion after a crash between native finalization and daemon terminalization', async () => {
  let manifest = '';
  const removals: string[] = [];
  let gcWouldFail = false;
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    remove: async (remotePath: string) => {
      removals.push(remotePath);
      return !gcWouldFail;
    },
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const result = await started.pendingHandle.transfer().finish();
  expect(result.status).toBe('completed');
  expect(JSON.parse(manifest)).toMatchObject({
    completion: { outPath: '/tmp/capture.mp4', nativePathDisposition: 'retirable' },
  });
  gcWouldFail = true;
  if (result.status === 'completed') {
    expect(result.result.nativePathDisposition).toBe('retired');
    await expect(runtime.screenRecordingReattach({ envelope: started.envelope })).resolves.toEqual({
      status: 'completed',
      // The marker froze its disposition before disposal, and the replay answers that one field from
      // the device in front of it, so a completed recording is not still owed a retirement it never
      // had to repeat. One value, from the stop and from the replay alike (ADR 0024 2.3).
      result: result.result,
      cleanup: { status: 'already-missing' },
    });
  }
  expect(removals).toHaveLength(1);
});

test('a device that kept the artifact it was told to remove is still owed the retirement', async () => {
  let manifest = '';
  const removals: string[] = [];
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    remove: async (remotePath: string) => {
      removals.push(remotePath);
      return true;
    },
    // A device that answers `rm` with success and keeps the file: the removal is reported, the
    // artifact is not gone, and the disposition has to say so rather than trust the exit status.
    exists: async () => true,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const result = await started.pendingHandle.transfer().finish();

  expect(result).toMatchObject({ status: 'cleanup-pending', reason: 'cleanup-unconfirmed' });
  // The completed marker names chunks the device has not proven gone, so recovery hands back a
  // handle that replays the export and removes them again, rather than a completion.
  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'active' });
  expect(removals).toHaveLength(1);
});

test('a recovered completed marker completes once the chunks it still names are removed', async () => {
  let manifest = '';
  const removals: string[] = [];
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    remove: async (remotePath: string) => {
      removals.push(remotePath);
      return true;
    },
    // The first removal is acknowledged and not performed; the second one is.
    exists: async () => removals.length < 2,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const first = await started.pendingHandle.transfer().finish();
  expect(first.status).toBe('cleanup-pending');

  const reattached = await runtime.screenRecordingReattach({ envelope: started.envelope });
  if (reattached.status !== 'active') throw new Error('expected a finishing handle');
  await expect(reattached.handle.finish()).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: '/tmp/capture.mp4', nativePathDisposition: 'retired' },
    cleanup: { status: 'cleaned' },
  });
  expect(removals).toHaveLength(2);
});

test('a probe that cannot answer after a crash leaves the retirement owed', async () => {
  let manifest = '';
  const removals: string[] = [];
  let removalAttempted = false;
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    remove: async (remotePath: string) => {
      removals.push(remotePath);
      removalAttempted = true;
      return true;
    },
    // A daemon that died before disposal can come back to a device it cannot question: an adb probe
    // that never ran proves nothing about the chunks, so neither the stop nor the replay may claim
    // the device retired them (ADR 0024 2.3).
    exists: async () => (removalAttempted ? ('uncertain' as const) : true),
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const result = await started.pendingHandle.transfer().finish();

  expect(result).toMatchObject({ status: 'cleanup-pending', reason: 'cleanup-unconfirmed' });
  // The completed marker names chunks the device has not proven gone, so recovery hands back a
  // handle that replays the export and removes them again, rather than a completion.
  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'active' });
  expect(removals).toHaveLength(1);
});

test('retains completed evidence while an exact persisted recorder identity remains alive', async () => {
  let manifest = '';
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    inspect: async () => 'owned-alive' as const,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  const native = JSON.parse(manifest);
  manifest = JSON.stringify({
    ...native,
    completion: {
      backend: 'adb screenrecord',
      outPath: native.outputPath,
      startedAt: native.startedAt,
      completedAt: native.startedAt + 1,
      scope: native.scope,
      showTouches: native.showTouches,
      recordOnlySession: native.recordOnlySession,
    },
  });

  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'ownership-fence-lost',
  });
  expect(JSON.parse(manifest)).toHaveProperty('completion');
});

test.each([
  ['reassigned to an unrelated process', 'ownership-lost'],
  ['reused by a replacement recorder on the same path', 'foreign-writer'],
] as const)(
  'hands completed evidence whose recorder pid was %s to a finishing handle, touching nothing',
  async (_name, ownership) => {
    let manifest = '';
    const removals: string[] = [];
    const runtime = await start({
      writeManifest: async ({ contents }: { contents: string }) => {
        manifest = contents;
      },
      readManifest: async () =>
        manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
      inspect: async () => ownership,
      remove: async (remotePath: string) => {
        removals.push(`artifact:${remotePath}`);
        return true;
      },
      removeManifest: async (manifestPath: string) => {
        removals.push(`marker:${manifestPath}`);
        return true;
      },
    });
    const started = await runtime.screenRecordingStart(recordingInput());
    const native = JSON.parse(manifest);
    manifest = JSON.stringify({
      ...native,
      completion: {
        backend: 'adb screenrecord',
        outPath: native.outputPath,
        startedAt: native.startedAt,
        completedAt: native.startedAt + 1,
        scope: native.scope,
        showTouches: native.showTouches,
        recordOnlySession: native.recordOnlySession,
      },
    });

    // The chunks are still on the device, so the replay is not a completion yet: the handle removes
    // them under its own exact-owner checks when it finishes.
    await expect(
      runtime.screenRecordingReattach({ envelope: started.envelope }),
    ).resolves.toMatchObject({ status: 'active' });
    expect(removals).toEqual([]);
    expect(JSON.parse(manifest)).toHaveProperty('completion');
  },
);

test('makes matching pending evidence cleanup-eligible and stops discovered exact recorder pids', async () => {
  let manifest = '';
  const removed: string[] = [];
  const signals: string[] = [];
  const stopped = new Set<string>();
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      return true;
    },
    findRunning: async () => ['66'],
    stop: async ({ pid }: { pid: string }) => {
      signals.push(pid);
      stopped.add(pid);
      return 'stopped' as const;
    },
    inspect: async () => 'missing' as const,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  manifest = JSON.stringify({
    ...JSON.parse(manifest),
    chunks: [],
    pendingRemotePath: '/data/local/tmp/agent-device-recording-777.mp4',
  });
  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'transport-not-reattachable',
    message: 'Android recording launch was interrupted before its process identity was committed.',
  });
  await expect(runtime.screenRecordingCleanup({ envelope: started.envelope })).resolves.toEqual({
    status: 'cleaned',
  });
  expect(removed).toEqual(['/data/local/tmp/agent-device-recording-777.mp4']);
  expect(signals).toEqual(['66']);
});

type Boot =
  | { observed: true; bootedAtMs: number; bootId: string }
  | { observed: false; reason: 'unobserved' };

/** The boot every recording in these tests started on. */
const START_BOOT: Boot = { observed: true, bootedAtMs: 0, bootId: 'boot-1' };

/**
 * A recording whose device no longer holds its evidence, on a device answering for another boot or
 * for no boot at all: the serial now names a replacement emulator, or the original one is down.
 */
async function startThenLoseEvidence(device: {
  manifest?: string;
  /** What the device answers for its boot once the evidence is lost. */
  boot: () => Promise<Boot>;
  /** What each read after the loss answers, in order; the last answer repeats. */
  reads?: readonly ('lost' | 'original')[];
  /** Runs inside each marker read after the loss, with that read's 1-based position. */
  onLostRead?: (position: number, signal: AbortSignal | undefined) => void;
}) {
  let manifest = '';
  let replaced = false;
  let readsAfterLoss = 0;
  const deviceCalls: string[] = [];
  const host = recordingHost({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async (_manifestPath: string, signal?: AbortSignal) => {
      const reads = device.reads ?? ['lost'];
      const answer = reads[Math.min(readsAfterLoss, reads.length - 1)];
      if (replaced) {
        readsAfterLoss += 1;
        device.onLostRead?.(readsAfterLoss, signal);
      }
      const contents = replaced && answer === 'lost' ? device.manifest : manifest;
      return contents ? { status: 'read' as const, contents } : { status: 'missing' as const };
    },
    observeBootTimeMs: async () => (replaced ? await device.boot() : START_BOOT),
    stop: async ({ pid }: { pid: string }) => {
      deviceCalls.push(`stop ${pid}`);
      return 'stopped' as const;
    },
    remove: async (remotePath: string) => {
      deviceCalls.push(`rm ${remotePath}`);
      return true;
    },
    removeManifest: async (manifestPath: string) => {
      deviceCalls.push(`rm ${manifestPath}`);
      return true;
    },
  });
  const runtime = await bind(host, new AbortController().signal);
  const started = await runtime.screenRecordingStart(recordingInput());
  expect(started.envelope.descriptor.body.recorderBootId).toBe('boot-1');
  replaced = true;
  deviceCalls.length = 0;
  return {
    runtime,
    /** The same device bound for another request. */
    rebind: async (signal: AbortSignal) => await bind(host, signal),
    envelope: started.envelope,
    deviceCalls,
  };
}

const FOREIGN_MARKER = JSON.stringify({
  version: 1,
  resourceKind: 'screen-recording',
  fenceToken: 'someone-else',
  fenceGeneration: 1,
  sessionId: 'other-session',
  deviceId: androidRecordingDevice.id,
  startedAt: 1,
  outputPath: '/tmp/other.mp4',
  scope: 'device',
  showTouches: false,
  recordOnlySession: false,
  chunks: [
    {
      index: 1,
      remotePath: '/sdcard/agent-device-recording-9.mp4',
      remotePid: '77',
      remoteStartTime: '5',
    },
  ],
  transportMode: 'local',
});

/**
 * A later boot that holds no marker of this recording proves its recorder gone, but not that any chunk
 * was lost: the file may still be on the device. The recording is missing without a cause, and the
 * other recording's marker is never touched.
 */
test.each([
  { holds: 'no marker', manifest: undefined },
  { holds: "another recording's marker", manifest: FOREIGN_MARKER },
])(
  'reports a recording missing without a cause on another boot that holds $holds',
  async ({ manifest }) => {
    const lost = await startThenLoseEvidence({
      manifest,
      boot: async () => ({ observed: true, bootedAtMs: 0, bootId: 'boot-2' }),
    });

    await expect(
      lost.runtime.screenRecordingReattach({ envelope: lost.envelope }),
    ).resolves.toEqual({ status: 'missing' });
    await expect(lost.runtime.screenRecordingCleanup({ envelope: lost.envelope })).resolves.toEqual(
      { status: 'already-missing' },
    );
    expect(lost.deviceCalls).toEqual([]);
  },
);

/**
 * The host clock is no witness to a reboot: one moved forward past the device's uptime would place
 * the boot after the recorder. Only another boot id proves it.
 */
test('keeps a recording fenced while its device answers for the boot it ran on, whatever the clock says', async () => {
  let boot: Boot = { observed: false, reason: 'unobserved' };
  const lost = await startThenLoseEvidence({ boot: async () => boot });
  const cases: Boot[] = [
    { observed: false, reason: 'unobserved' },
    { observed: true, bootedAtMs: Number.MAX_SAFE_INTEGER, bootId: 'boot-1' },
  ];
  for (const answer of cases) {
    boot = answer;
    await expect(
      lost.runtime.screenRecordingReattach({ envelope: lost.envelope }),
    ).resolves.toMatchObject({ status: 'unreattachable', reason: 'ownership-fence-lost' });
    await expect(
      lost.runtime.screenRecordingCleanup({ envelope: lost.envelope }),
    ).resolves.toMatchObject({ status: 'cleanup-pending', reason: 'ownership-fence-lost' });
  }
  expect(lost.deviceCalls).toEqual([]);
});

test('reads no boot proof from a descriptor that never recorded its boot', async () => {
  const lost = await startThenLoseEvidence({
    boot: async () => ({ observed: true, bootedAtMs: 0, bootId: 'boot-2' }),
  });
  const { recorderBootId: _recorded, ...legacyBody } = lost.envelope.descriptor.body;
  const legacy = {
    ...lost.envelope,
    descriptor: { ...lost.envelope.descriptor, body: legacyBody },
  };

  await expect(lost.runtime.screenRecordingReattach({ envelope: legacy })).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'ownership-fence-lost',
  });
  await expect(lost.runtime.screenRecordingCleanup({ envelope: legacy })).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'ownership-fence-lost',
  });
});

test('asks no boot question of a device that cannot read the recording evidence', async () => {
  const boot = vi.fn(async () => START_BOOT);
  let unreachable = false;
  const runtime = await start({
    readManifest: async () =>
      unreachable
        ? { status: 'unavailable' as const, message: 'adb timed out' }
        : { status: 'missing' as const },
    observeBootTimeMs: boot,
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  unreachable = true;
  boot.mockClear();

  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'unreattachable', reason: 'owner-unavailable' });
  await expect(runtime.screenRecordingCleanup({ envelope: started.envelope })).resolves.toEqual({
    status: 'cleanup-pending',
    reason: 'owner-unavailable',
  });
  expect(boot).not.toHaveBeenCalled();
});

test('reattaches a recording whose marker reads only once the later boot unlocked its storage', async () => {
  const lost = await startThenLoseEvidence({
    boot: async () => ({ observed: true, bootedAtMs: 0, bootId: 'boot-2' }),
    // Storage still locked at the first read, readable at the read the probes bracket.
    reads: ['lost', 'original'],
  });

  await expect(
    lost.runtime.screenRecordingReattach({ envelope: lost.envelope }),
  ).resolves.toMatchObject({ status: 'active' });
});

test('keeps a recording fenced while its marker read is not bracketed by one boot', async () => {
  let probes = 0;
  const lost = await startThenLoseEvidence({
    boot: async () => {
      probes += 1;
      return { observed: true, bootedAtMs: 0, bootId: `boot-${probes + 1}` };
    },
  });

  await expect(
    lost.runtime.screenRecordingReattach({ envelope: lost.envelope }),
  ).resolves.toMatchObject({ status: 'unreattachable', reason: 'ownership-fence-lost' });
  expect(probes).toBe(2);
});

/**
 * A canceled request must not leave adb reads running, and must not settle the record from a read
 * the abort cut short: the transport turns an aborted boot read into `unobserved`, which alone would
 * read as an ownership loss. Each read receives the request's signal, and a fresh request reads the
 * same device and settles it.
 */
test.each([
  { point: 'the first boot probe', abortAt: { probe: 1 } },
  { point: 'the marker read the probes bracket', abortAt: { read: 2 } },
])('a request canceled during $point stops reading and settles nothing', async ({ abortAt }) => {
  const canceled = new AbortController();
  const reason = new Error('request canceled');
  let probes = 0;
  const readSignals: (AbortSignal | undefined)[] = [];
  const lost = await startThenLoseEvidence({
    boot: async () => {
      probes += 1;
      if (probes === abortAt.probe) {
        canceled.abort(reason);
        return { observed: false, reason: 'unobserved' };
      }
      return { observed: true, bootedAtMs: 0, bootId: 'boot-2' };
    },
    onLostRead: (position, signal) => {
      readSignals.push(signal);
      if (position !== abortAt.read) return;
      canceled.abort(reason);
      // A transport that honours the signal stops this read instead of answering it.
      signal?.throwIfAborted();
    },
  });
  const request = await lost.rebind(canceled.signal);

  await expect(request.screenRecordingCleanup({ envelope: lost.envelope })).rejects.toBe(reason);
  expect(readSignals).toEqual(readSignals.map(() => canceled.signal));
  expect(probes).toBe(1);
  await expect(request.screenRecordingReattach({ envelope: lost.envelope })).rejects.toBe(reason);
  expect(probes).toBe(1);
  expect(lost.deviceCalls).toEqual([]);

  const retry = await lost.rebind(new AbortController().signal);
  await expect(retry.screenRecordingCleanup({ envelope: lost.envelope })).resolves.toEqual({
    status: 'already-missing',
  });
  expect(lost.deviceCalls).toEqual([]);
});

/**
 * Startup and claim recovery clean a recording through its record. A plain reboot keeps the marker,
 * so the cleanup still asks the device about its boot, and the record says why the recording ended
 * only by the shared discard rule: another boot, a one-chunk marker, and a file that holds no video.
 * A file that may hold video is still discarded by the ordinary exact-owner cleanup, with no cause.
 */
test.each([
  {
    case: 'an empty file on another boot',
    bootId: 'boot-2',
    size: 0,
    cause: { cause: 'boot-ended' },
  },
  { case: 'an empty file on the boot it ran on', bootId: 'boot-1', size: 0, cause: {} },
  { case: 'a file that may hold video on another boot', bootId: 'boot-2', size: 4_096, cause: {} },
])('cleans a kept marker with $case', async ({ bootId, size, cause }) => {
  let manifest = '';
  let rebooted = false;
  const removed: string[] = [];
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    removeManifest: async () => {
      removed.push('manifest');
      manifest = '';
      return true;
    },
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      return true;
    },
    size: async () => (rebooted ? size : 4_096),
    inspect: async () => (rebooted ? 'missing' : 'owned-alive'),
    stop: async () => 'already-missing' as const,
    findRunning: async () => [],
    observeBootTimeMs: async () => ({
      observed: true,
      bootedAtMs: 0,
      bootId: rebooted ? bootId : 'boot-1',
    }),
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  rebooted = true;

  await expect(runtime.screenRecordingCleanup({ envelope: started.envelope })).resolves.toEqual({
    status: 'cleaned',
    ...cause,
  });
  expect(removed).toEqual([expect.stringMatching(/agent-device-recording-\d+\.mp4$/), 'manifest']);
});

/** A boot that changed while the first recorder was launched is not the boot it runs on. */
test('saves no boot for a recorder whose launch a reboot interrupted', async () => {
  const boots = ['boot-1', 'boot-2'];
  const runtime = await start({
    observeBootTimeMs: async () => ({
      observed: true,
      bootedAtMs: 0,
      bootId: boots.shift() ?? 'boot-2',
    }),
  });
  const started = await runtime.screenRecordingStart(recordingInput());

  expect(started.envelope.descriptor.body).not.toHaveProperty('recorderBootId');
});

/**
 * Cleanup reads the marker, then the boot proof reads it again on the proven boot. A marker replaced
 * in between belongs to another recording now, so the proof's read decides: nothing of this recording
 * is left, the record is missing without a cause, and the other recording's marker stays.
 */
test('cleans by the marker the boot proof read, not a stale first read', async () => {
  const lost = await startThenLoseEvidence({
    manifest: FOREIGN_MARKER,
    boot: async () => ({ observed: true, bootedAtMs: 0, bootId: 'boot-2' }),
    // The first cleanup read still finds this recording's marker; the bracketed one finds another's.
    reads: ['original', 'lost'],
  });

  await expect(lost.runtime.screenRecordingCleanup({ envelope: lost.envelope })).resolves.toEqual({
    status: 'already-missing',
  });
  expect(lost.deviceCalls).toEqual([]);
});

/**
 * A lone chunk whose file a later boot left absent cannot be finished by a stop, which refuses with
 * the step that clears it. The next start's dead-owner recovery then proves the loss on the marker
 * it read on that boot, discards only this recording's marker and file, and names the cause.
 */
test('a lone chunk a later boot left absent is refused to a stop and settled by recovery', async () => {
  let manifest = '';
  let rebooted = false;
  const removed: string[] = [];
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    removeManifest: async () => {
      removed.push('manifest');
      manifest = '';
      return true;
    },
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      return true;
    },
    exists: async () => !rebooted,
    size: async () => (rebooted ? undefined : 4_096),
    inspect: async () => (rebooted ? 'missing' : 'owned-alive'),
    stop: async () => 'already-missing' as const,
    findRunning: async () => [],
    observeBootTimeMs: async () => ({
      observed: true,
      bootedAtMs: 0,
      bootId: rebooted ? 'boot-2' : 'boot-1',
    }),
  });
  const started = await runtime.screenRecordingStart(recordingInput());
  rebooted = true;

  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'transport-not-reattachable',
    hint: expect.stringContaining('record start --scope device'),
  });
  expect(removed).toEqual([]);
  await expect(runtime.screenRecordingCleanup({ envelope: started.envelope })).resolves.toEqual({
    status: 'cleaned',
    cause: 'boot-ended',
  });
  expect(removed).toEqual([expect.stringMatching(/agent-device-recording-\d+\.mp4$/), 'manifest']);
});

/** Disposing a reattached handle nobody used releases it; only an explicit cleanup removes files. */
test('disposing an unused reattached handle keeps the recording evidence', async () => {
  let manifest = '';
  const removed: string[] = [];
  const runtime = await start({
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () =>
      manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
    removeManifest: async () => {
      removed.push('manifest');
      return true;
    },
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      return true;
    },
  });
  const started = await runtime.screenRecordingStart(recordingInput());

  const reattached = await runtime.screenRecordingReattach({ envelope: started.envelope });
  if (reattached.status !== 'active')
    throw new Error(`Expected a handle, got ${reattached.status}`);
  await reattached.handle[Symbol.asyncDispose]();
  expect(removed).toEqual([]);
});

/**
 * The refusal names `record start --scope device` only when that start's exact-owner cleanup can
 * dispose of the recording: its recorder is proven gone. An unreadable identity or a foreign writer
 * on the path would leave the cleanup pending, so those keep the retry hint.
 */
test.each([
  { recorder: 'missing', discards: true },
  { recorder: 'ownership-lost', discards: true },
  { recorder: 'uncertain', discards: false },
  { recorder: 'foreign-writer', discards: false },
] as const)(
  'an absent-file refusal whose recorder is $recorder',
  async ({ recorder, discards }) => {
    let manifest = '';
    let lost = false;
    const runtime = await start({
      writeManifest: async ({ contents }: { contents: string }) => {
        manifest = contents;
      },
      readManifest: async () =>
        manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
      exists: async () => !lost,
      inspect: async () => (lost ? recorder : 'owned-alive'),
    });
    const started = await runtime.screenRecordingStart(recordingInput());
    lost = true;

    const refused = await runtime.screenRecordingReattach({ envelope: started.envelope });
    expect(refused).toMatchObject({
      status: 'unreattachable',
      reason: 'transport-not-reattachable',
    });
    expect('hint' in refused ? refused.hint : undefined).toEqual(
      discards ? expect.stringContaining('record start --scope device') : undefined,
    );
  },
);
