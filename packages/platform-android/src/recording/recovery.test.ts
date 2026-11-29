import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import {
  androidRecordingDevice,
  recordingHost,
  recordingInput,
  recordingProcess,
} from './fixtures.ts';
import { bindAndroidScreenRecordingRuntime } from './runtime.ts';

const start = async (overrides: Record<string, unknown>) =>
  await bindAndroidScreenRecordingRuntime({
    host: recordingHost(overrides),
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal: new AbortController().signal,
  });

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
    exists: async () => true,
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
  await expect(reattached.handle.finish()).resolves.toMatchObject({
    status: 'completed',
    result: { nativePathDisposition: 'retirable' },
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

  expect(result.status).toBe('completed');
  if (result.status !== 'completed') return;
  expect(result.result.nativePathDisposition).toBe('retirable');
  await expect(runtime.screenRecordingReattach({ envelope: started.envelope })).resolves.toEqual({
    status: 'completed',
    result: result.result,
  });
  expect(removals).toHaveLength(1);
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

  expect(result.status).toBe('completed');
  if (result.status !== 'completed') return;
  expect(result.result.nativePathDisposition).toBe('retirable');
  await expect(runtime.screenRecordingReattach({ envelope: started.envelope })).resolves.toEqual({
    status: 'completed',
    result: result.result,
  });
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
  'terminalizes completed evidence whose recorder pid was %s, touching nothing',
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

    await expect(runtime.screenRecordingReattach({ envelope: started.envelope })).resolves.toEqual({
      status: 'completed',
      result: {
        backend: 'adb screenrecord',
        outPath: native.outputPath,
        startedAt: native.startedAt,
        completedAt: native.startedAt + 1,
        scope: native.scope,
        showTouches: native.showTouches,
        recordOnlySession: native.recordOnlySession,
        // Nothing was disposed of here, and the disposition the replay serves is read from the
        // device rather than from the marker — which this marker never carried at all.
        nativePathDisposition: 'retirable',
      },
    });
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

test.each([
  {
    caseName: 'a rotation interrupted its next launch',
    chunks: (first: unknown) => [first],
    pendingRemotePath: '/sdcard/agent-device-recording-2.mp4',
    // The pending launch may hold frames even when the committed chunk is gone.
    gone: (first: { remotePath: string }) => first.remotePath,
  },
  {
    caseName: 'its active artifact went',
    chunks: (first: unknown) => [
      first,
      {
        index: 2,
        remotePath: '/sdcard/agent-device-recording-2.mp4',
        remotePid: '43',
        remoteStartTime: '1',
      },
    ],
    pendingRemotePath: undefined,
    gone: () => '/sdcard/agent-device-recording-2.mp4',
  },
])(
  'keeps a recording with committed chunks reattachable after $caseName',
  async ({ chunks, pendingRemotePath, gone }) => {
    let manifest = '';
    let gonePath = '';
    const runtime = await start({
      writeManifest: async ({ contents }: { contents: string }) => {
        manifest = contents;
      },
      readManifest: async () =>
        manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
      inspect: async () => 'missing' as const,
      exists: async (remotePath: string) => remotePath !== gonePath,
    });
    const started = await runtime.screenRecordingStart(recordingInput());
    const evidence = JSON.parse(manifest);
    gonePath = gone(evidence.chunks[0]);
    manifest = JSON.stringify({
      ...evidence,
      chunks: chunks(evidence.chunks[0]),
      ...(pendingRemotePath === undefined ? {} : { pendingRemotePath }),
    });

    await expect(
      runtime.screenRecordingReattach({ envelope: started.envelope }),
    ).resolves.toMatchObject({ status: 'active' });
  },
);

/**
 * A recording whose device no longer holds its evidence, on a device answering for a later boot or
 * for no boot at all: the serial now names a replacement emulator, or the original one is down.
 */
async function startThenLoseEvidence(device: {
  manifest?: string;
  boot: () => Promise<
    { observed: true; bootedAtMs: number } | { observed: false; reason: 'unobserved' }
  >;
}) {
  let manifest = '';
  let replaced = false;
  let launchedAtMs = Number.POSITIVE_INFINITY;
  const deviceCalls: string[] = [];
  const runtime = await start({
    // The launch takes a moment, so an instant read before it is told apart from one after it.
    start: async ({ remotePath }: { remotePath: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      launchedAtMs = Date.now();
      return recordingProcess('42', remotePath);
    },
    writeManifest: async ({ contents }: { contents: string }) => {
      manifest = contents;
    },
    readManifest: async () => {
      const contents = replaced ? device.manifest : manifest;
      return contents ? { status: 'read' as const, contents } : { status: 'missing' as const };
    },
    observeBootTimeMs: device.boot,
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
  const started = await runtime.screenRecordingStart(recordingInput());
  const recorderLiveAtMs = started.envelope.descriptor.body.recorderLiveAtMs as number;
  expect(recorderLiveAtMs).toBeGreaterThanOrEqual(launchedAtMs);
  replaced = true;
  deviceCalls.length = 0;
  return { runtime, envelope: started.envelope, recorderLiveAtMs, deviceCalls };
}

test('settles a recording whose serial now answers for a boot that began after its recorder ran', async () => {
  let bootedAtMs = 0;
  const lost = await startThenLoseEvidence({
    boot: async () => ({ observed: true, bootedAtMs }),
  });
  bootedAtMs = lost.recorderLiveAtMs + 1;

  await expect(lost.runtime.screenRecordingReattach({ envelope: lost.envelope })).resolves.toEqual({
    status: 'missing',
  });
  await expect(lost.runtime.screenRecordingCleanup({ envelope: lost.envelope })).resolves.toEqual({
    status: 'already-missing',
  });
  expect(lost.deviceCalls).toEqual([]);
});

test('leaves another recording the replacement boot holds alone while it settles this one', async () => {
  let bootedAtMs = 0;
  const foreign = JSON.stringify({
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
  const lost = await startThenLoseEvidence({
    manifest: foreign,
    boot: async () => ({ observed: true, bootedAtMs }),
  });
  bootedAtMs = lost.recorderLiveAtMs + 1;

  await expect(lost.runtime.screenRecordingReattach({ envelope: lost.envelope })).resolves.toEqual({
    status: 'missing',
  });
  await expect(lost.runtime.screenRecordingCleanup({ envelope: lost.envelope })).resolves.toEqual({
    status: 'already-missing',
  });
  expect(lost.deviceCalls).toEqual([]);
});

test('keeps a recording fenced while its device cannot place its boot after the recorder', async () => {
  let boot: { observed: true; bootedAtMs: number } | { observed: false; reason: 'unobserved' } = {
    observed: false,
    reason: 'unobserved',
  };
  const lost = await startThenLoseEvidence({ boot: async () => boot });
  const cases = [
    { observed: false as const, reason: 'unobserved' as const },
    // The boot the recorder ran on, or one no later than when it was seen running.
    { observed: true as const, bootedAtMs: lost.recorderLiveAtMs },
    { observed: true as const, bootedAtMs: lost.recorderLiveAtMs - 60_000 },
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

test('reads no boot proof from a descriptor that never recorded when its recorder ran', async () => {
  const lost = await startThenLoseEvidence({
    boot: async () => ({ observed: true, bootedAtMs: Number.MAX_SAFE_INTEGER }),
  });
  const { recorderLiveAtMs: _recorded, ...legacyBody } = lost.envelope.descriptor.body;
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
  const boot = vi.fn(async () => ({
    observed: true as const,
    bootedAtMs: Number.MAX_SAFE_INTEGER,
  }));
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

  await expect(
    runtime.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'unreattachable', reason: 'owner-unavailable' });
  await expect(runtime.screenRecordingCleanup({ envelope: started.envelope })).resolves.toEqual({
    status: 'cleanup-pending',
    reason: 'owner-unavailable',
  });
  expect(boot).not.toHaveBeenCalled();
});

test('keeps a recording whose stop began fenced after a later boot, for an export', async () => {
  let bootedAtMs = 0;
  const lost = await startThenLoseEvidence({
    boot: async () => ({ observed: true, bootedAtMs }),
  });
  bootedAtMs = lost.recorderLiveAtMs + 1;
  // A stop that got as far as collecting may have left the only copy on the host.
  const stopped = {
    ...lost.envelope,
    metadata: { ...lost.envelope.metadata, stoppedAtMs: lost.recorderLiveAtMs + 1 },
  };

  await expect(lost.runtime.screenRecordingReattach({ envelope: stopped })).resolves.toMatchObject({
    status: 'unreattachable',
    reason: 'ownership-fence-lost',
  });
  expect(lost.deviceCalls).toEqual([]);
});
