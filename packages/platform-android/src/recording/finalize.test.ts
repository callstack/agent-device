import fs from 'node:fs';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { normalizeError } from '@agent-device/kernel/errors';
import type { DurableCaptureProgress } from '@agent-device/contracts/durable-resource';
import type { JsonObject } from '@agent-device/contracts/client';
import { mp4Atom, mp4MovieHeader } from '@agent-device/capture-kit/recording-mp4-fixtures';
import { mkdtempForTestSync } from '../__tests__/test-utils/tmp-dir.ts';
import { finalizeAndroidRecording, finishFromJournal, journaledChunkCount } from './finalize.ts';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { bindAndroidScreenRecordingRuntime } from './runtime.ts';
import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';
import {
  androidRecordingDevice,
  noVideoContainerRefusal,
  recordingHost,
  recordingInput,
} from './fixtures.ts';
import { createNativeManifest, decodeNativeManifest, type NativeManifest } from './manifest.ts';
import { snapshot } from './live-snapshot.ts';

const REMOTE_CHUNK = '/sdcard/agent-device-recording-1.mp4';

function evidenceFor(chunks: readonly string[]): NativeManifest {
  return createNativeManifest(
    androidRecordingDevice,
    recordingInput(),
    1,
    chunks.map((remotePath, offset) => ({
      index: offset + 1,
      remotePath,
      remotePid: String(41 + offset),
      remoteStartTime: '7',
    })),
    undefined,
    'local',
  );
}

function completedProgress(learned: JsonObject): DurableCaptureProgress {
  return {
    learned,
    record: () => {},
  };
}

test('writes terminal coordinates before removing a fenced Android artifact', async () => {
  const calls: string[] = [];
  const host = recordingHost({
    writeManifest: async ({ contents }: { contents: string }) => {
      calls.push(JSON.parse(contents).completion ? 'completed' : 'active');
    },
    remove: async (remotePath: string) => {
      calls.push(`remove:${remotePath}`);
      return true;
    },
  });
  const input = recordingInput();
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);
  await expect(
    finalizeAndroidRecording({
      host,
      transport,
      evidence: evidenceFor([REMOTE_CHUNK]),
      manifestPath: '/sdcard/agent-device-recording-active.json',
      recording: snapshot(input, 1),
      startedAtMs: 1,
    }),
  ).resolves.toMatchObject({ status: 'completed' });
  expect(calls).toEqual(['completed', `remove:${REMOTE_CHUNK}`]);
});

test('serves the export from a copy of the collected chunk and retires the copy', async () => {
  const files = recordingFileStore();
  let finalizedStartedAt: number | undefined;
  const host = recordingHost({
    files,
    finalize: {
      complete: async (input: { outputPath: string; startedAt?: number }) => {
        expect(input).toHaveProperty('outputWritten', true);
        const { outputPath, startedAt } = input;
        expect(files.exists(outputPath)).toBe(true);
        finalizedStartedAt = startedAt;
        return {};
      },
    },
  });
  const input = recordingInput();
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  await expect(
    finalizeAndroidRecording({
      host,
      transport,
      evidence: evidenceFor([REMOTE_CHUNK]),
      manifestPath: '/sdcard/agent-device-recording-active.json',
      recording: snapshot(input, 1),
      startedAtMs: 1_700_000_000_789,
    }),
  ).resolves.toMatchObject({ status: 'completed' });

  expect(finalizedStartedAt).toBe(1_700_000_000_789);
  expect(files.exists('/tmp/capture.mp4')).toBe(true);
  expect(files.exists('/tmp/capture.collected.mp4')).toBe(false);
});

type ChunkState = 'playable' | 'empty' | 'absent' | 'no index' | 'pull failed' | 'unverified';

async function recordingWithChunks(states: ChunkState[]) {
  const files = recordingFileStore();
  const paths = states.map((_, index) => `/sdcard/agent-device-recording-${index + 1}.mp4`);
  const removed: string[] = [];
  const pulls: string[] = [];
  let marker = '';
  const complete = vi.fn(async () => ({}));
  const host = recordingHost({
    files,
    size: async (remotePath: string) => {
      const state = states[paths.indexOf(remotePath)];
      if (state === 'absent') return undefined;
      return state === 'empty' ? 0 : 4096;
    },
    pullPlayable: async ({ remotePath }: { remotePath: string }) => {
      pulls.push(remotePath);
      const state = states[paths.indexOf(remotePath)];
      return {
        stdout: '',
        stderr: '',
        exitCode: state === 'pull failed' ? 1 : 0,
        playable: state === 'playable',
      };
    },
    finalize: {
      complete,
      sniff: async ({ outputPath }: { outputPath: string }) => {
        if (states[paths.indexOf(pulls.at(-1)!)] === 'no index')
          throw noVideoContainerRefusal(outputPath);
      },
    },
    writeManifest: async ({ contents }: { contents: string }) => {
      marker = contents;
    },
    remove: async (remotePath: string) => {
      removed.push(remotePath);
      return true;
    },
  });
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);
  const manifest = journal();
  const input = { ...recordingInput(), clientOutputPath: '/client/capture.mp4' };
  const recording = snapshot(input, 1);
  const evidence = { ...evidenceFor(paths), clientOutputPath: input.clientOutputPath };
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const stop = async () => {
    const result = finalizeAndroidRecording({
      host,
      transport,
      evidence,
      manifestPath: '/sdcard/agent-device-recording-active.json',
      recording,
      startedAtMs: 1,
      progress: manifest.progress(),
    }).catch((error: unknown) => normalizeError(error));
    await vi.runAllTimersAsync();
    return await result;
  };
  return {
    files,
    paths,
    removed,
    pulls,
    complete,
    stop,
    marker: () => decodeNativeManifest(marker),
    host,
    recording,
    manifest,
  };
}

test.each(['empty', 'absent', 'no index'] as const)(
  'exports chunk 2 when chunk 1 is %s',
  async (loss) => {
    const subject = await recordingWithChunks([loss, 'playable']);
    const { paths, files, removed, complete } = subject;
    const result = await subject.stop();
    expect(result).toMatchObject({
      status: 'completed',
      result: {
        outPath: '/tmp/capture.mp4',
        clientOutPath: '/client/capture.mp4',
        warning: expect.stringContaining(paths[0]!),
      },
    });
    expect(subject.pulls).toEqual(
      loss === 'no index' ? [paths[0], paths[0], paths[0], paths[1]] : [paths[1]],
    );
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ showTouches: false }));
    expect([...files.files.keys()]).toEqual(['/tmp/capture.mp4']);
    expect(removed).toEqual(paths);
    expect(subject.marker()?.completion?.outPath).toBe('/tmp/capture.mp4');
    expect(subject.marker()?.completion?.chunks).toBeUndefined();
  },
);

test('a journal-only retry exports the playable chunks in order and keeps the loss warning', async () => {
  const subject = await recordingWithChunks(['playable', 'no index', 'playable', 'absent']);
  subject.complete.mockRejectedValueOnce(new Error('finalizer unavailable'));
  expect(await subject.stop()).toMatchObject({ message: 'finalizer unavailable' });
  expect(subject.removed).toEqual([]);
  const progress = subject.manifest.progress();
  const chunkCount = journaledChunkCount(progress.learned);
  expect(chunkCount).toBe(2);
  const result = await finishFromJournal({
    host: subject.host,
    recording: subject.recording,
    startedAtMs: 1,
    chunkCount: chunkCount!,
    progress,
  });
  expect(result).toMatchObject({
    status: 'completed',
    result: {
      chunks: [
        { index: 1, clientOutPath: '/client/capture.mp4' },
        { index: 2, clientOutPath: '/client/capture.part-002.mp4' },
      ],
      warning: expect.stringContaining(subject.paths[1]!),
    },
  });
  if (result.status === 'completed') expect(result.result.warning).toContain(subject.paths[3]);
  expect([...subject.files.files.keys()]).toEqual([
    '/tmp/capture.mp4',
    '/tmp/capture.part-002.mp4',
  ]);
});

test.each(['pull failed', 'unverified'] as const)(
  'keeps the recording retryable on %s',
  async (failure) => {
    const states: ChunkState[] = ['playable', failure, 'playable'];
    const subject = await recordingWithChunks(states);
    const result = await subject.stop();
    expect(result).toMatchObject({
      code: 'COMMAND_FAILED',
      message: expect.stringContaining(subject.paths[1]!),
    });
    expect(subject.pulls).toContain(subject.paths[2]);
    expect(subject.removed).toEqual([]);
    expect(subject.marker()).toBeUndefined();
    expect(subject.files.exists('/tmp/capture.mp4')).toBe(false);
    states[1] = failure === 'pull failed' ? 'empty' : 'playable';
    expect(await subject.stop()).toMatchObject({ status: 'completed' });
    expect(subject.removed).toEqual(subject.paths);
    expect([...subject.files.files.keys()].filter((file) => file.includes('.collected'))).toEqual(
      [],
    );
  },
);

test('a retry with the device marker keeps the reduced set and discards only owned copies', async () => {
  const subject = await recordingWithChunks(['playable', 'playable', 'no index', 'empty']);
  const unrelated = '/tmp/capture.collected.part-004.mp4';
  subject.files.files.set(unrelated, 'unrelated');
  subject.complete.mockRejectedValueOnce(new Error('finalizer unavailable'));
  expect(await subject.stop()).toMatchObject({ message: 'finalizer unavailable' });
  const pulls = subject.pulls.length;
  const retry = await subject.stop();
  expect(retry).toMatchObject({
    status: 'completed',
    result: { warning: expect.stringContaining(subject.paths[2]!) },
  });
  expect(subject.pulls).toHaveLength(pulls);
  expect(subject.files.files.get(unrelated)).toBe('unrelated');
  expect(subject.files.exists('/tmp/capture.collected.part-003.mp4')).toBe(false);
  const marker = subject.marker()!;
  expect(marker.completion?.chunks).toHaveLength(2);
  const invalid = (chunks: unknown) =>
    decodeNativeManifest(
      JSON.stringify({ ...marker, completion: { ...marker.completion, chunks } }),
    );
  const [first, second] = marker.completion!.chunks!;
  const silent = { ...marker.completion, warning: undefined };
  expect(decodeNativeManifest(JSON.stringify({ ...marker, completion: silent }))).toBeUndefined();
  expect(invalid([])).toBeUndefined();
  expect(invalid([first])).toBeUndefined();
  expect(invalid([first, { ...second, clientOutPath: '/client/other.mp4' }])).toBeUndefined();
});

test('a chunked recording with no playable video remains retryable', async () => {
  const subject = await recordingWithChunks(['empty', 'no index']);
  const error = await subject.stop();
  expect(error).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'recording-output-unplayable' },
  });
  expect(subject.removed).toEqual([]);
  expect(subject.complete).not.toHaveBeenCalled();
});

test('reattachment can recover the first chunk after the last one disappeared and replay the result', async () => {
  let marker = '';
  let interrupted = false;
  const missing = '/sdcard/agent-device-recording-2.mp4';
  const host = recordingHost({
    writeManifest: async ({ contents }: { contents: string }) => {
      marker = contents;
    },
    readManifest: async () =>
      marker ? { status: 'read', contents: marker } : { status: 'missing' },
    size: async (remotePath: string) => (remotePath === missing ? undefined : 4096),
    inspect: async () => (interrupted ? 'missing' : 'owned-alive'),
  });
  const runtime = await bindAndroidScreenRecordingRuntime({
    host,
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal: new AbortController().signal,
  });
  const { envelope } = await runtime.screenRecordingStart(recordingInput());
  const active = decodeNativeManifest(marker)!;
  const last = { index: 2, remotePath: missing, remotePid: '43', remoteStartTime: '7' };
  marker = JSON.stringify({ ...active, chunks: [...active.chunks, last] });
  interrupted = true;
  const recovered = await runtime.screenRecordingReattach({ envelope });
  expect(recovered.status).toBe('active');
  if (recovered.status !== 'active') return;
  const first = await recovered.handle.finish();
  expect(first).toMatchObject({
    status: 'completed',
    result: { warning: expect.stringContaining(missing) },
  });
  await expect(runtime.screenRecordingReattach({ envelope })).resolves.toEqual(first);
});

test('a stop that already collected serves the export without signalling again', async () => {
  const calls: string[] = [];
  const files = recordingFileStore({ '/tmp/capture.collected.mp4': 'recorded' });
  const host = recordingHost({
    files,
    stop: async () => {
      calls.push('stop');
      return 'stopped' as const;
    },
    pullPlayable: async ({ outputPath }: { outputPath: string }) => {
      calls.push(`pull:${outputPath}`);
      files.files.set(outputPath, 'recorded');
      return { stdout: '', stderr: '', exitCode: 0, playable: true };
    },
  });
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  const outcome = await finalizeAndroidRecording({
    host,
    transport,
    evidence: evidenceFor([REMOTE_CHUNK]),
    manifestPath: '/sdcard/agent-device-recording-active.json',
    recording: snapshot(recordingInput(), 1),
    startedAtMs: 1,
    progress: completedProgress({
      stopObservation: { recorder: 'confirmed' },
      collectedPath: '/tmp/capture.collected.mp4',
    }),
  });

  expect(calls).toEqual([]);
  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  expect(outcome.result.stopObservation).toEqual({ recorder: 'confirmed' });
  expect(files.exists('/tmp/capture.mp4')).toBe(true);
});

test('a chunked export the finalizer refuses leaves the caller paths empty and the pulled set for the retry', async () => {
  const files = recordingFileStore();
  const host = recordingHost({
    files,
    finalize: {
      complete: async () => {
        throw new Error('recording was not finalized into a playable video');
      },
    },
  });
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  await expect(
    finalizeAndroidRecording({
      host,
      transport,
      evidence: evidenceFor([REMOTE_CHUNK, '/sdcard/agent-device-recording-2.mp4']),
      manifestPath: '/sdcard/agent-device-recording-active.json',
      recording: snapshot(recordingInput(), 1),
      startedAtMs: 1,
    }),
  ).rejects.toThrow('playable video');

  expect(files.exists('/tmp/capture.mp4')).toBe(false);
  expect(files.exists('/tmp/capture.part-002.mp4')).toBe(false);
  expect(files.exists('/tmp/capture.collected.mp4')).toBe(true);
  expect(files.exists('/tmp/capture.collected.part-002.mp4')).toBe(true);
});

test('answers with the disposition the device shows after disposal', async () => {
  const host = recordingHost({
    // The device agrees to every removal and then keeps listing the file, which is the case the
    // disposition exists for: the caller is told the chunks are still owed a removal.
    exists: async () => true,
  });
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  const outcome = await finalizeAndroidRecording({
    host,
    transport,
    evidence: evidenceFor([REMOTE_CHUNK]),
    manifestPath: '/sdcard/agent-device-recording-active.json',
    recording: snapshot(recordingInput(), 1),
    startedAtMs: 1,
  });

  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  expect(outcome.result.stopObservation).toEqual({ recorder: 'confirmed' });
  expect(outcome.result.nativePathDisposition).toBe('retirable');
});

test('discloses the finalizer, the platform limit, and the split in one answer', async () => {
  const host = recordingHost({
    finalize: {
      complete: async () => ({ warning: 'recording was exported without touch overlays' }),
    },
  });
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  const outcome = await finalizeAndroidRecording({
    host,
    transport,
    evidence: evidenceFor([REMOTE_CHUNK, '/sdcard/agent-device-recording-2.mp4']),
    manifestPath: '/sdcard/agent-device-recording-active.json',
    recording: snapshot({ ...recordingInput(), showTouches: false }, 1),
    startedAtMs: 1,
    reachedLimit: true,
  });

  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  const warning = outcome.result.warning ?? '';
  expect(warning).toMatch(
    /^recording was exported without touch overlays Android adb screenrecord is capped at 180s/,
  );
  expect(warning).toContain('Android adb screenrecord stopped before record stop');
  expect(outcome.result.chunks).toEqual([
    { index: 1, path: '/tmp/capture.mp4' },
    { index: 2, path: '/tmp/capture.part-002.mp4' },
  ]);
});

test('measures a pulled MP4 against the window the host bracketed around the recorder', async () => {
  const directory = mkdtempForTestSync('agent-device-android-finalize-');
  const calls: string[] = [];
  const host = recordingHost({
    stop: async () => {
      calls.push('stop');
      return 'stopped' as const;
    },
    isRunning: async () => false,
    pullPlayable: async ({ outputPath }: { outputPath: string }) => {
      calls.push('pull');
      fs.writeFileSync(
        outputPath,
        Buffer.concat([
          mp4Atom('mdat', Buffer.alloc(8)),
          mp4Atom(
            'moov',
            mp4Atom('mvhd', mp4MovieHeader({ version: 0, timescale: 1_000, duration: 7_000 })),
          ),
        ]),
      );
      return { stdout: '', stderr: '', exitCode: 0, playable: true };
    },
  });
  const input = { ...recordingInput(), outputPath: path.join(directory, 'capture.mp4') };
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);
  const outcome = await finalizeAndroidRecording({
    host,
    transport,
    evidence: evidenceFor([REMOTE_CHUNK]),
    manifestPath: '/sdcard/agent-device-recording-active.json',
    recording: snapshot(input, 1),
    startedAtMs: Date.now() - 16_000,
  });

  expect(calls).toEqual(['stop', 'pull']);
  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  expect(outcome.result.capturedDurationMs).toBe(7_000);
  expect(outcome.result.outPath).toBe(path.join(directory, 'capture.mp4'));
  expect(outcome.result.warning).toMatch(/it covers 7\.0s of the 16\.\ds recording window\./);
});

test('a retried commit serves every chunk and the captured length its first attempt finalized', async () => {
  const directory = mkdtempForTestSync('agent-device-android-retry-');
  const files = recordingFileStore();
  let completedWrites = 0;
  const host = recordingHost({
    files,
    isRunning: async () => false,
    pullPlayable: async ({ outputPath }: { outputPath: string }) => {
      fs.writeFileSync(outputPath, playableMp4(90_000));
      files.files.set(outputPath, 'pulled');
      return { stdout: '', stderr: '', exitCode: 0, playable: true };
    },
    writeManifest: async ({ contents }: { contents: string }) => {
      // The export is finalized and journaled; the device refuses the completion marker once, which
      // is the commit failure a retried `record stop` has to replay rather than redo.
      if (JSON.parse(contents).completion && ++completedWrites === 1) {
        throw new Error('adb: device offline');
      }
    },
  });
  const input = { ...recordingInput(), outputPath: path.join(directory, 'capture.mp4') };
  const evidence = evidenceFor([REMOTE_CHUNK, '/sdcard/agent-device-recording-2.mp4']);
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);
  const manifest = journal();
  const stop = () =>
    finalizeAndroidRecording({
      host,
      transport,
      evidence,
      manifestPath: '/sdcard/agent-device-recording-active.json',
      recording: snapshot(input, 1),
      startedAtMs: Date.now() - 181_000,
      progress: manifest.progress(),
    });

  await expect(stop()).rejects.toThrow('device offline');
  const outcome = await stop();

  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  expect(outcome.result.chunks).toEqual([
    { index: 1, path: path.join(directory, 'capture.mp4') },
    { index: 2, path: path.join(directory, 'capture.part-002.mp4') },
  ]);
  expect(outcome.result.capturedDurationMs).toBe(180_000);
});

test('a stop resumed after its collect measures the window its first attempt signalled', async () => {
  const directory = mkdtempForTestSync('agent-device-android-resume-');
  const collectedPath = path.join(directory, 'capture.collected.mp4');
  fs.writeFileSync(collectedPath, playableMp4(7_000));
  const files = recordingFileStore({ [collectedPath]: 'pulled' });
  const host = recordingHost({ files });
  const input = { ...recordingInput(), outputPath: path.join(directory, 'capture.mp4') };
  const startedAtMs = Date.now() - 120_000;
  const transport = await host.screenRecording.android.resolve(androidRecordingDevice);

  const outcome = await finalizeAndroidRecording({
    host,
    transport,
    evidence: evidenceFor([REMOTE_CHUNK]),
    manifestPath: '/sdcard/agent-device-recording-active.json',
    recording: snapshot(input, 1),
    startedAtMs,
    // Signalled 7.5 s in, then the first attempt failed and this one runs almost two minutes later.
    progress: completedProgress({
      stopObservation: { recorder: 'confirmed' },
      stoppedAtMs: startedAtMs + 7_500,
      collectedPath,
    }),
  });

  expect(outcome.status).toBe('completed');
  if (outcome.status !== 'completed') return;
  expect(outcome.result.capturedDurationMs).toBe(7_000);
  expect(outcome.result.warning).toBeUndefined();
});

function playableMp4(durationMs: number): Buffer {
  return Buffer.concat([
    mp4Atom('mdat', Buffer.alloc(8)),
    mp4Atom(
      'moov',
      mp4Atom('mvhd', mp4MovieHeader({ version: 0, timescale: 1_000, duration: durationMs })),
    ),
  ]);
}

function journal() {
  let stored: JsonObject | undefined;
  return {
    progress: (): DurableCaptureProgress => ({
      learned: stored,
      record: (fact) => {
        stored = { ...(stored ?? {}), ...fact };
      },
    }),
  };
}
