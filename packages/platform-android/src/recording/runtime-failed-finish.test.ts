import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type {
  ScreenRecordingCompletion,
  ScreenRecordingLiveHandle,
  ScreenRecordingRuntimeOperations,
} from '@agent-device/contracts/screen-recording-runtime';
import {
  adoptStartedDurableCapture,
  createDurableCaptureResourceStore,
  finishLiveDurableCapture,
  finishRecoveredDurableCapture,
  type DurableCaptureRecordDefinition,
} from '@agent-device/capture-kit/durable-capture';
import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';
import { mkdtempForTestSync } from '../__tests__/test-utils/tmp-dir.ts';
import {
  androidRecordingDevice,
  noVideoContainerRefusal,
  recordingHost,
  recordingInput,
} from './fixtures.ts';
import { bindAndroidScreenRecordingRuntime } from './runtime.ts';

/**
 * ADR 0024 rule 6 on the backend that loses data today: a collect that fails must leave the
 * device-side artifact and the native manifest exactly where the next `record stop` looks.
 */
test('a failed collect preserves the Android artifact and native manifest for the next stop', async () => {
  vi.useFakeTimers();
  try {
    const directory = mkdtempForTestSync('agent-device-android-failed-finish-');
    const calls: string[] = [];
    const remoteFiles = new Set<string>();
    let pullSucceeds = false;
    let nativeManifest = '';
    const host = recordingHost({
      start: async ({ remotePath }: { remotePath: string }) => {
        remoteFiles.add(remotePath);
        return { process: { pid: '42', remotePath, startTime: '1' } };
      },
      exists: async (remotePath: string) => remoteFiles.has(remotePath),
      size: async (remotePath: string) => (remoteFiles.has(remotePath) ? 4_096 : undefined),
      pullPlayable: async ({ remotePath }: { remotePath: string }) => {
        calls.push('pull');
        return pullSucceeds && remoteFiles.has(remotePath)
          ? { stdout: '', stderr: '', exitCode: 0, playable: true }
          : { stdout: '', stderr: 'adb: failed to pull', exitCode: 1, playable: false };
      },
      remove: async (remotePath: string) => {
        calls.push(`remove:${remotePath}`);
        remoteFiles.delete(remotePath);
        return true;
      },
      writeManifest: async ({ contents }: { contents: string }) => {
        nativeManifest = contents;
      },
      readManifest: async () =>
        nativeManifest
          ? { status: 'read' as const, contents: nativeManifest }
          : { status: 'missing' as const },
      removeManifest: async () => {
        calls.push('remove:manifest');
        nativeManifest = '';
        return true;
      },
    });
    const input = { ...recordingInput(), outputPath: path.join(directory, 'capture.mp4') };
    const owner = localRuntimeOwner('android');
    const runtime = await bindAndroidScreenRecordingRuntime({
      host,
      device: androidRecordingDevice,
      owner,
      signal: new AbortController().signal,
    });
    const started = await runtime.screenRecordingStart(input);
    const nativeChunk = [...remoteFiles];
    const recording = await adoptAndroidRecording({
      sessionName: input.sessionId,
      owner,
      pendingHandle: started.pendingHandle,
      envelope: started.envelope,
    });

    const firstStop = recording.finish();
    const refused = expect(firstStop).rejects.toThrow('playable Android recording');
    await vi.advanceTimersByTimeAsync(3_000);
    await refused;

    expect(calls.filter((call) => call.startsWith('remove'))).toEqual([]);
    expect(remoteFiles).toEqual(new Set(nativeChunk));
    expect(JSON.parse(nativeManifest)).not.toHaveProperty('completion');
    expect(recording.manifestRecord()).toMatchObject({
      status: 'decoded',
      envelope: { lifecycle: 'open' },
    });
    expect(recording.activeHandle()).toBeDefined();

    pullSucceeds = true;
    const secondStop = recording.finish();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(secondStop).resolves.toMatchObject({ outPath: input.outputPath });
    expect(remoteFiles).toEqual(new Set());
    expect(JSON.parse(nativeManifest)).toMatchObject({ completion: { outPath: input.outputPath } });
    expect(recording.activeHandle()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

/**
 * The device a reboot test drives: the boot the recorder started on, a pull that writes a copy that
 * never plays (a recorder a reboot killed never wrote its index), and the marker that a plain reboot
 * keeps on `/sdcard`.
 */
async function startRebootableRecording(options: {
  pullPlays?: boolean;
  /** A file the reboot left before any data reached storage. */
  emptyAfterReboot?: boolean;
  /**
   * What the host's container check says of a pulled copy that did not play: `no-container` is a
   * file with no MP4 index, `validator-timeout` a video whose validator ran out of time.
   */
  copy?: 'no-container' | 'validator-timeout';
  finalize?: Record<string, unknown>;
}) {
  const directory = mkdtempForTestSync('agent-device-android-reboot-finish-');
  const files = recordingFileStore();
  const removed: string[] = [];
  const remoteFiles = new Set<string>();
  const device = { bootId: 'boot-1', nativeManifest: '', markerUnreadable: false };
  const host = recordingHost({
    files,
    start: async ({ remotePath }: { remotePath: string }) => {
      remoteFiles.add(remotePath);
      return { process: { pid: '42', remotePath, startTime: '1' } };
    },
    exists: async (remotePath: string) => remoteFiles.has(remotePath),
    size: async (remotePath: string) =>
      remoteFiles.has(remotePath)
        ? options.emptyAfterReboot && device.bootId !== 'boot-1'
          ? 0
          : 4_096
        : undefined,
    pullPlayable: async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      playable: options.pullPlays === true,
    }),
    findRunning: async () => [],
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      remoteFiles.delete(remotePath);
      return true;
    },
    writeManifest: async ({ contents }: { contents: string }) => {
      device.nativeManifest = contents;
    },
    readManifest: async () =>
      device.markerUnreadable
        ? { status: 'unavailable' as const, message: 'adb timed out' }
        : device.nativeManifest
          ? { status: 'read' as const, contents: device.nativeManifest }
          : { status: 'missing' as const },
    removeManifest: async () => {
      removed.push('manifest');
      device.nativeManifest = '';
      return true;
    },
    observeBootTimeMs: async () => ({ observed: true, bootedAtMs: 0, bootId: device.bootId }),
    finalize: {
      sniff: async ({ outputPath }: { outputPath: string }) => {
        if (options.copy !== 'validator-timeout') throw noVideoContainerRefusal(outputPath);
      },
      ...options.finalize,
    },
  });
  const input = { ...recordingInput(), outputPath: path.join(directory, 'capture.mp4') };
  const owner = localRuntimeOwner('android');
  const runtime = await bindAndroidScreenRecordingRuntime({
    host,
    device: androidRecordingDevice,
    owner,
    signal: new AbortController().signal,
  });
  const started = await runtime.screenRecordingStart(input);
  expect(started.envelope.descriptor.body.recorderBootId).toBe('boot-1');
  const recording = await adoptAndroidRecording({
    sessionName: input.sessionId,
    owner,
    pendingHandle: started.pendingHandle,
    envelope: started.envelope,
  });
  return {
    runtime,
    outputPath: input.outputPath,
    device,
    files,
    removed,
    remoteFiles,
    nativeChunk: [...remoteFiles],
    collectedCopy: path.join(directory, 'capture.collected.mp4'),
    recording,
  };
}

/**
 * A plain reboot kills the recorder before it writes a playable file and keeps the marker on
 * `/sdcard`. Once the device answers for another boot, the stop settles as `boot-ended`, discards what
 * the recording's own marker names, and removes the copy its own pulls wrote. On the boot the recorder
 * ran on, the failed pull stays a retrieval failure that keeps everything for the retry.
 */
test.each([
  { file: 'has no video container', boot: 'another boot', bootId: 'boot-2', settles: true },
  { file: 'has no video container', boot: 'the boot it ran on', bootId: 'boot-1', settles: false },
  { file: 'is empty', boot: 'another boot', bootId: 'boot-2', settles: true, empty: true },
  // A validator that ran out of time proves nothing about the copy, which may be a whole video.
  {
    file: 'only timed out its validator',
    boot: 'another boot',
    bootId: 'boot-2',
    settles: false,
    copy: 'validator-timeout' as const,
  },
])('a stop whose file $file on $boot', async ({ bootId, settles, empty, copy }) => {
  vi.useFakeTimers();
  try {
    const subject = await startRebootableRecording({ emptyAfterReboot: empty, copy });
    subject.device.bootId = bootId;

    const stop = subject.recording.finish();
    const settled = settles
      ? expect(stop).resolves.toEqual({ status: 'ended', cause: 'boot-ended' })
      : expect(stop).rejects.toThrow('playable Android recording');
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;

    if (settles) {
      expect(subject.removed).toEqual([...subject.nativeChunk, 'manifest']);
      expect(subject.files.exists(subject.collectedCopy)).toBe(false);
      expect(subject.recording.manifestRecord()).toMatchObject({
        status: 'decoded',
        envelope: { lifecycle: 'completed', metadata: { endedCause: 'boot-ended' } },
      });
      expect(subject.recording.activeHandle()).toBeUndefined();
    } else {
      expect(subject.removed).toEqual([]);
      expect(subject.remoteFiles).toEqual(new Set(subject.nativeChunk));
      expect(subject.recording.manifestRecord()).toMatchObject({
        status: 'decoded',
        envelope: { lifecycle: 'open' },
      });
      expect(subject.recording.activeHandle()).toBeDefined();
    }
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A collected set is a video. A stop that collected it and then failed to finalize keeps it for the
 * retry, and a reboot before that retry changes nothing: the retry fails the same way and keeps the
 * set, the marker, and the device file.
 */
test('a reboot after a collected stop never discards the collected video', async () => {
  vi.useFakeTimers();
  try {
    const timeout = new Error('video validator compile timed out');
    const subject = await startRebootableRecording({
      pullPlays: true,
      finalize: {
        complete: async () => {
          throw timeout;
        },
      },
    });

    const first = subject.recording.finish();
    const firstRefused = expect(first).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(5_000);
    await firstRefused;
    expect(subject.files.exists(subject.collectedCopy)).toBe(true);

    subject.device.bootId = 'boot-2';
    const retry = subject.recording.finish();
    const retryRefused = expect(retry).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(5_000);
    await retryRefused;

    expect(subject.files.exists(subject.collectedCopy)).toBe(true);
    expect(subject.removed).toEqual([]);
    expect(subject.device.nativeManifest).not.toBe('');
    expect(subject.recording.manifestRecord()).toMatchObject({
      status: 'decoded',
      envelope: { lifecycle: 'open' },
    });
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A stop that journaled a collected set and then failed holds a video on the host. When this daemon
 * lost its live handle and the device holds no usable marker of the recording (a later boot left
 * none, or the marker cannot be read), the recovered stop finishes that journaled set from host facts
 * alone and removes nothing from the device. Disposal never confirms over that journal first.
 */
test.each([
  { marker: 'gone after a later boot', unreadable: false },
  { marker: 'unreadable', unreadable: true },
])(
  'a recovered stop finishes the journaled video when its marker is $marker',
  async ({ unreadable }) => {
    vi.useFakeTimers();
    try {
      let finalizes = 0;
      const timeout = new Error('video validator compile timed out');
      const subject = await startRebootableRecording({
        pullPlays: true,
        finalize: {
          complete: async () => {
            finalizes += 1;
            if (finalizes === 1) throw timeout;
            return {};
          },
        },
      });
      const first = subject.recording.finish();
      const firstRefused = expect(first).rejects.toBe(timeout);
      await vi.advanceTimersByTimeAsync(5_000);
      await firstRefused;
      expect(subject.files.exists(subject.collectedCopy)).toBe(true);

      subject.device.bootId = 'boot-2';
      if (unreadable) subject.device.markerUnreadable = true;
      else subject.device.nativeManifest = '';
      subject.recording.forgetHandle();
      const record = subject.recording.manifestRecord();
      if (record.status !== 'decoded') throw new Error('Expected a decodable record');
      await expect(
        subject.runtime.screenRecordingCleanup({ envelope: record.envelope }),
      ).resolves.toMatchObject({ status: 'cleanup-pending', reason: 'cleanup-unconfirmed' });
      // The video is finished from the journal first, but the device still holds the chunk the journal
      // names, and nothing proves whose it is now, so the stop removes nothing and asks for its
      // removal by hand instead of a retry that could not settle it.
      const pending = subject.recording.finishRecovered(subject.runtime);
      const refused = expect(pending).rejects.toMatchObject({
        details: {
          reason: 'manual-recovery-required',
          cleanupStatus: 'cleanup-pending',
          retriable: false,
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      expect(subject.files.exists(subject.outputPath)).toBe(true);
      expect(subject.recording.manifestRecord()).toMatchObject({
        status: 'decoded',
        envelope: { lifecycle: 'open', metadata: { cleanupStatus: 'cleanup-pending' } },
      });

      // Once the device answers that the chunk is gone, the next stop completes from the journal.
      subject.remoteFiles.clear();
      const recovered = subject.recording.finishRecovered(subject.runtime);
      const served = expect(recovered).resolves.toMatchObject({ outPath: subject.outputPath });
      await vi.advanceTimersByTimeAsync(5_000);
      await served;

      expect(finalizes).toBe(2);
      expect(subject.removed).toEqual([]);
      expect(subject.recording.manifestRecord()).toMatchObject({
        status: 'decoded',
        envelope: {
          lifecycle: 'completed',
          metadata: { outPath: subject.outputPath, cleanupStatus: 'already-missing' },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

/**
 * The loss is this recording's only by its own marker on the proven boot. When that marker was removed
 * or replaced before the proof read it, the stop keeps its original failure instead of `boot-ended`.
 */
test('a stop whose marker the proven boot no longer holds keeps its failure', async () => {
  vi.useFakeTimers();
  try {
    const subject = await startRebootableRecording({ emptyAfterReboot: true });
    subject.device.bootId = 'boot-2';
    subject.device.nativeManifest = '';

    const stop = subject.recording.finish();
    const refused = expect(stop).rejects.toThrow('holds no video');
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;

    expect(subject.removed).toEqual([]);
    expect(subject.recording.manifestRecord()).toMatchObject({
      status: 'decoded',
      envelope: { lifecycle: 'open' },
    });
  } finally {
    vi.useRealTimers();
  }
});

test('a stop canceled during its reboot proof discards nothing and keeps the record open', async () => {
  vi.useFakeTimers();
  try {
    const subject = await startRebootableRecording({});
    subject.device.bootId = 'boot-2';
    const canceled = new AbortController();
    const reason = new Error('request canceled');
    canceled.abort(reason);

    const stop = subject.recording.finish(canceled.signal);
    const refused = expect(stop).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;

    expect(subject.removed).toEqual([]);
    expect(subject.recording.manifestRecord()).toMatchObject({
      status: 'decoded',
      envelope: { lifecycle: 'open' },
    });
  } finally {
    vi.useRealTimers();
  }
});

type AndroidRecordingSession = Readonly<{
  recording?: Readonly<{
    handle: ScreenRecordingLiveHandle;
    envelope: DurableResourceEnvelope<'screen-recording'>;
  }>;
}>;

/**
 * The daemon's recording record assembled around the real Android handle: the same definition the
 * daemon declares in `packages/capture-kit/src/capture-admission/screen-recording-session-resource.ts`, including its policy,
 * driving the shared coordinator.
 */
async function adoptAndroidRecording(params: {
  sessionName: string;
  owner: RuntimeOwnerRef;
  pendingHandle: PendingTransferGuard<ScreenRecordingLiveHandle>;
  envelope: DurableResourceEnvelope<'screen-recording'>;
}) {
  const store = createDurableCaptureResourceStore({
    resourceKind: 'screen-recording',
    fileName: 'screen-recording.resource.json',
    displayName: 'screen recording',
  });
  const definition: DurableCaptureRecordDefinition<'screen-recording', ScreenRecordingCompletion> =
    {
      resourceKind: 'screen-recording',
      displayName: 'screen recording',
      store,
      failedFinishPolicy: 'preserve-retry-material',
      completionMetadata: (completion) => ({ outPath: completion.outPath }),
      messages: {
        noActive: 'no active recording',
        cleanupPendingHint: 'Keep screen-recording.resource.json and retry stop.',
      },
    };
  const sessionsDir = mkdtempForTestSync('agent-device-android-failed-finish-session-');
  let session: AndroidRecordingSession = {};
  const sessionStore = {
    resolveSessionDir: (name: string) => path.join(sessionsDir, name),
  };
  const binding = {
    address: params.sessionName,
    sessionDir: sessionStore.resolveSessionDir(params.sessionName),
    read: () => session.recording,
    assertAdoptable: () => {
      if (session.recording) throw new Error('Already recording');
    },
    canPersist: () => !session.recording,
    adopt: (recording: AndroidRecordingSession['recording']) => {
      session = { ...session, recording };
    },
    clear: (expected: NonNullable<AndroidRecordingSession['recording']>) => {
      if (session.recording?.handle !== expected.handle) return 'resource-changed' as const;
      session = { ...session, recording: undefined };
      return 'cleared' as const;
    },
  };
  const resourcePath = store.resolvePath(binding.sessionDir);
  await adoptStartedDurableCapture(
    definition,
    {
      reportUndurableCleanup: () => {},
      binding,
      device: androidRecordingDevice,
      owner: params.owner,
      fence: params.envelope.fence,
      pendingHandle: params.pendingHandle,
      envelope: params.envelope,
      throwIfCanceled: () => {},
    },
    resourcePath,
  );
  return {
    finish: (signal?: AbortSignal) =>
      finishLiveDurableCapture(
        definition,
        {
          binding,
          intent: 'capture',
          signal,
        },
        resourcePath,
      ),
    /** A `record stop` after this daemon lost the live handle, through the exact owner's runtime. */
    finishRecovered: (runtime: ScreenRecordingRuntimeOperations) =>
      finishRecoveredDurableCapture(definition, {
        resourcePath,
        scope: {
          signal: new AbortController().signal,
          diagnostics: { emit: () => {} },
          progress: { report: () => {} },
        },
        acquireControl: async () => ({
          reattach: async (envelope) => await runtime.screenRecordingReattach({ envelope }),
          cleanup: async (envelope) => await runtime.screenRecordingCleanup({ envelope }),
          [Symbol.asyncDispose]: async () => {},
        }),
      }),
    forgetHandle: () => {
      session = { ...session, recording: undefined };
    },
    manifestRecord: () => store.read(resourcePath),
    activeHandle: () => session.recording?.handle,
  };
}
