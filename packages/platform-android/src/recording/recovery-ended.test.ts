import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { JsonObject } from '@agent-device/contracts/client';
import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';
import { collectedRecordingPath } from '@agent-device/capture-kit/recording-stop-sequence';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import { screenRecordingDurableResource } from '@agent-device/capture-kit/screen-recording-session-resource';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { androidRecordingDevice, recordingHost, recordingInput } from './fixtures.ts';
import { bindAndroidScreenRecordingRuntime } from './runtime.ts';

const OUTPUT = '/tmp/capture.mp4';
const FIRST = '/sdcard/agent-device-recording-1.mp4';
const ACTIVE = '/sdcard/agent-device-recording-2.mp4';
const PENDING = '/sdcard/agent-device-recording-3.mp4';

type Boot = { observed: true; bootedAtMs: number } | { observed: false; reason: 'unobserved' };

/**
 * A recording whose owner died, as the device shows it to recovery afterwards: `chunks` committed
 * remote paths, the active recorder answering `recorder`, and only `playable` artifacts playing.
 * `log` keeps every device call that moves or removes something, in order.
 */
async function deadOwnerRecording(device: {
  chunks: readonly string[];
  recorder: 'missing' | 'ownership-lost' | 'foreign-writer' | 'uncertain' | 'owned-alive';
  /** Recorder states by pid, over `recorder`: chunk N records under pid 100 + N - 1. */
  recorders?: Readonly<Record<string, 'missing' | 'owned-alive' | 'uncertain'>>;
  playable?: readonly string[];
  /** Remote paths whose pulled copy the validator ran out of time on. */
  undecided?: readonly string[];
  /** Remote paths the device no longer holds. */
  absent?: readonly string[];
  pullExitCode?: number;
  /** A host file that appears just after the export checked its path was free. */
  writtenAfterCheck?: Readonly<Record<string, string>>;
  pendingRemotePath?: string;
  pendingWriters?: { writers: readonly string[]; conclusive: boolean };
  /** Remote paths whose pull never finishes on its own. */
  hangPulls?: readonly string[];
  boot?: () => Promise<Boot>;
  /** Host files that appeared after `record start` prepared the output path. */
  laterHostFiles?: Readonly<Record<string, string>>;
}) {
  let manifest = '';
  const files = recordingFileStore();
  const log: string[] = [];
  const pulls: { remotePath: string; outputPath: string; signal?: AbortSignal }[] = [];
  const binding = new AbortController();
  let recovering = false;
  const stopped = new Set<string>();
  let stallsLeft = 0;
  const runtime = await bindAndroidScreenRecordingRuntime({
    host: recordingHost({
      files,
      writeManifest: async ({ contents }: { contents: string }) => {
        manifest = contents;
      },
      readManifest: async () =>
        manifest ? { status: 'read' as const, contents: manifest } : { status: 'missing' as const },
      removeManifest: async () => {
        if (recovering) log.push('rm marker');
        return true;
      },
      inspect: async ({ pid }: { pid: string }) =>
        !recovering
          ? 'owned-alive'
          : stopped.has(pid)
            ? 'missing'
            : (device.recorders?.[pid] ?? device.recorder),
      // The host's stop reads the identity first and signals only a recorder still running.
      stop: async ({ pid }: { pid: string }) => {
        const pending = device.pendingWriters?.writers.includes(pid) === true;
        const state = device.recorders?.[pid] ?? device.recorder;
        if (stopped.has(pid) || (!pending && state !== 'owned-alive'))
          return 'already-missing' as const;
        log.push(`stop ${pid}`);
        stopped.add(pid);
        return 'stopped' as const;
      },
      exists: async (remotePath: string) => !device.absent?.includes(remotePath),
      remove: async (remotePath: string) => {
        if (recovering) log.push(`rm ${remotePath}`);
        return true;
      },
      findRunning: async (remotePath: string) =>
        remotePath === device.pendingRemotePath && device.pendingWriters
          ? {
              writers: device.pendingWriters.writers
                .filter((pid) => !stopped.has(pid))
                .map((pid) => ({ pid, remotePath, startTime: '9' })),
              conclusive: device.pendingWriters.conclusive,
            }
          : { writers: [], conclusive: true },
      pullPlayable: async (
        input: { remotePath: string; outputPath: string },
        pullSignal?: AbortSignal,
      ) => {
        log.push(`pull ${input.remotePath}`);
        pulls.push({ ...input, signal: pullSignal });
        const stall = stallsLeft > 0;
        if (stall) stallsLeft -= 1;
        if (stall || device.hangPulls?.includes(input.remotePath))
          await new Promise((_resolve, reject) => {
            pullSignal?.addEventListener('abort', () => reject(pullSignal.reason), { once: true });
          });
        const playable = (device.playable ?? device.chunks).includes(input.remotePath);
        const playabilityUnknown = device.undecided?.includes(input.remotePath) === true;
        // A pull writes the host copy whether or not it plays; only the copy that plays is kept.
        files.files.set(input.outputPath, 'pulled');
        return {
          stdout: '',
          stderr: '',
          exitCode: device.pullExitCode ?? 0,
          playable: playable && !playabilityUnknown,
          ...(playabilityUnknown ? { playabilityUnknown } : {}),
        };
      },
      observeBootTimeMs: device.boot,
      outputs: {
        exists: async (filePath: string) => {
          const present = files.files.has(filePath);
          const appearing = device.writtenAfterCheck?.[filePath];
          if (appearing !== undefined) files.files.set(filePath, appearing);
          return present;
        },
      },
      finalize: {
        sniff: async ({ outputPath }: { outputPath: string }) => {
          if (!files.files.has(outputPath)) throw new Error(`ENOENT ${outputPath}`);
        },
        complete: async () => ({}),
      },
    }),
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal: binding.signal,
  });
  const started = await runtime.screenRecordingStart({ ...recordingInput(), outputPath: OUTPUT });
  const native = JSON.parse(manifest);
  manifest = JSON.stringify({
    ...native,
    chunks: device.chunks.map((remotePath, offset) => ({
      index: offset + 1,
      remotePath,
      remotePid: String(100 + offset),
      remoteStartTime: '7',
    })),
    ...(device.pendingRemotePath === undefined
      ? {}
      : { pendingRemotePath: device.pendingRemotePath }),
  });
  recovering = true;
  for (const [filePath, contents] of Object.entries(device.laterHostFiles ?? {}))
    files.files.set(filePath, contents);
  return {
    runtime,
    envelope: started.envelope,
    files,
    log,
    pulls,
    binding,
    stallNextPulls: (count: number) => {
      stallsLeft = count;
    },
  };
}

async function reattachActive(recording: Awaited<ReturnType<typeof deadOwnerRecording>>) {
  const reattached = await recording.runtime.screenRecordingReattach({
    envelope: recording.envelope,
  });
  if (reattached.status !== 'active')
    throw new Error(`expected an active recording, got ${reattached.status}`);
  return reattached.handle;
}

/** The settlement a stale-claim owner runs, over a record written where the claim's state lives. */
async function settleAsClaimOwner(recording: Awaited<ReturnType<typeof deadOwnerRecording>>) {
  const sessionsDir = mkdtempForTestSync('android-recording-settlement-');
  const resourcePath = screenRecordingDurableResource.store.resolvePath(
    path.join(sessionsDir, recording.envelope.sessionId),
  );
  screenRecordingDurableResource.store.write(resourcePath, recording.envelope);
  const outcome = await screenRecordingDurableResource.recoverOne(
    {
      sessionsDir,
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      reattachedSettlement: 'finish',
      acquireControl: async () => ({
        reattach: async (envelope) => await recording.runtime.screenRecordingReattach({ envelope }),
        cleanup: async (envelope) => await recording.runtime.screenRecordingCleanup({ envelope }),
        [Symbol.asyncDispose]: async () => {},
      }),
    },
    resourcePath,
  );
  return { outcome, record: screenRecordingDurableResource.store.read(resourcePath) };
}

test('exports the chunks that play and keeps a cut-off one beside the video', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    // The pid of the cut-off recorder now answers for another process.
    recorder: 'ownership-lost',
    playable: [FIRST],
  });

  const handle = await reattachActive(recording);
  // Reattach reads nothing large: what plays is the export's question.
  expect(recording.pulls).toEqual([]);
  const kept = '/tmp/capture.unplayable-2.mp4';
  await expect(handle.finish()).resolves.toMatchObject({
    status: 'completed',
    result: {
      outPath: OUTPUT,
      stopObservation: { recorder: 'lost', why: 'owner-session-lost' },
      warning: expect.stringContaining(kept),
    },
  });
  // Nothing is signalled, a copy that does not play is pulled again as a live stop would, and a
  // device chunk goes only once its bytes sit on the host.
  expect(recording.log).toEqual([
    `pull ${FIRST}`,
    `pull ${ACTIVE}`,
    `pull ${ACTIVE}`,
    `pull ${ACTIVE}`,
    `rm ${FIRST}`,
    `rm ${ACTIVE}`,
  ]);
  expect(recording.files.files.get(OUTPUT)).toBe('pulled');
  expect(recording.files.files.get(kept)).toBe('pulled');
  expect(recording.files.exists(chunkPathAt(OUTPUT, 2))).toBe(false);
  expect(recording.files.exists(chunkPathAt(collectedRecordingPath(OUTPUT), 2))).toBe(false);
});

test('an earlier chunk that does not play is kept too, and the later one exported', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    playable: [ACTIVE],
  });

  await expect((await reattachActive(recording)).finish()).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: OUTPUT, warning: expect.stringContaining('/tmp/capture.unplayable-1.mp4') },
  });
  expect(recording.files.files.get('/tmp/capture.unplayable-1.mp4')).toBe('pulled');
  expect(recording.pulls.map(({ remotePath }) => remotePath)).toEqual([
    FIRST,
    FIRST,
    FIRST,
    ACTIVE,
  ]);
});

test('stops every chunk recorder still running, not only the active one', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    // Rotation commits the next chunk before it stops the previous recorder.
    recorders: { '100': 'owned-alive', '101': 'owned-alive' },
  });

  await expect((await reattachActive(recording)).finish()).resolves.toMatchObject({
    result: { stopObservation: { recorder: 'confirmed' } },
  });
  expect(recording.log.slice(0, 2)).toEqual(['stop 100', 'stop 101']);
});

test('keeps the recording while one of its recorders cannot be placed', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    recorders: { '100': 'uncertain' },
  });

  const settled = await settleAsClaimOwner(recording);
  expect(settled.outcome).toBe('retained');
  expect(recording.log).toEqual([]);
});

test('a claim owner settles a recording whose only chunk was cut off, keeping its bytes', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    playable: [],
  });

  const settled = await settleAsClaimOwner(recording);
  const kept = '/tmp/capture.unplayable-1.mp4';
  expect(settled.outcome).toBe('recovered');
  expect(settled.record).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'completed',
      metadata: { androidRecoveredChunks: [{ index: 1, verdict: 'unplayable', path: kept }] },
    },
  });
  expect(recording.log).toEqual([
    `pull ${ACTIVE}`,
    `pull ${ACTIVE}`,
    `pull ${ACTIVE}`,
    `rm ${ACTIVE}`,
    'rm marker',
  ]);
  expect(recording.files.files.get(kept)).toBe('pulled');
  expect(recording.files.exists(collectedRecordingPath(OUTPUT))).toBe(false);
  expect(recording.files.exists(OUTPUT)).toBe(false);
});

test.each([
  { caseName: 'pull the device does not answer', device: { pullExitCode: 1 } },
  { caseName: 'validator that runs out of time', device: { undecided: [ACTIVE] } },
])('keeps a recording through a $caseName, after the stop path retries', async (variant) => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    ...variant.device,
  });

  const settled = await settleAsClaimOwner(recording);
  expect(settled.outcome).toBe('retained');
  expect(settled.record).toMatchObject({ status: 'decoded', envelope: { lifecycle: 'open' } });
  expect(recording.log).toEqual([`pull ${ACTIVE}`, `pull ${ACTIVE}`, `pull ${ACTIVE}`]);
  expect(recording.files.exists(collectedRecordingPath(OUTPUT))).toBe(false);
  expect(recording.files.exists('/tmp/capture.unplayable-1.mp4')).toBe(false);
});

test('an interrupted launch beside a gone active artifact settles through its cleanup', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    absent: [ACTIVE],
    pendingRemotePath: PENDING,
    pendingWriters: { writers: [], conclusive: true },
  });

  const settled = await settleAsClaimOwner(recording);
  expect(settled.outcome).toBe('recovered');
  expect(settled.record).toMatchObject({ status: 'decoded', envelope: { lifecycle: 'completed' } });
  expect(recording.pulls).toEqual([]);
});

test.each([
  { caseName: 'pull of the only chunk', chunks: [ACTIVE], stalled: ACTIVE },
  { caseName: 'pull of a later chunk', chunks: [FIRST, ACTIVE], stalled: ACTIVE },
])('a stalled $caseName ends with its binding and leaves no unjournaled copy', async (stall) => {
  const recording = await deadOwnerRecording({
    chunks: stall.chunks,
    recorder: 'missing',
    hangPulls: [stall.stalled],
  });
  const handle = await reattachActive(recording);
  const facts: JsonObject[] = [];

  const finishing = handle.finish({ learned: undefined, record: (fact) => facts.push(fact) });
  await expect
    .poll(() => recording.pulls.some(({ remotePath }) => remotePath === stall.stalled))
    .toBe(true);
  recording.binding.abort(new Error('binding closed'));
  await expect(finishing).rejects.toThrow('binding closed');
  const collected = collectedRecordingPath(OUTPUT);
  // The chunk it finished is journaled, counted, and stays for the next attempt; the stalled one is
  // gone.
  expect(recording.files.exists(chunkPathAt(collected, 1))).toBe(stall.chunks.length === 2);
  expect(facts.filter((fact) => fact.androidCollectedChunks === 1)).toHaveLength(
    stall.chunks.length === 2 ? 1 : 0,
  );
  expect(recording.files.exists(chunkPathAt(collected, 2))).toBe(false);
  expect(recording.log.filter((entry) => !entry.startsWith('pull '))).toEqual([]);
});

test('a later attempt resumes from the chunks an earlier one journaled', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    hangPulls: [ACTIVE],
  });
  const facts: JsonObject = {};
  const journal = () => ({
    learned: { ...facts },
    record: (fact: JsonObject) => Object.assign(facts, fact),
  });
  const first = (await reattachActive(recording)).finish(journal());
  await expect.poll(() => recording.pulls.length).toBe(2);
  recording.binding.abort(new Error('binding closed'));
  await expect(first).rejects.toThrow('binding closed');

  const retry = await deadOwnerRecording({ chunks: [FIRST, ACTIVE], recorder: 'missing' });
  for (const [filePath, contents] of recording.files.files)
    retry.files.files.set(filePath, contents);
  await expect((await reattachActive(retry)).finish(journal())).resolves.toMatchObject({
    status: 'completed',
    result: { chunks: [{ index: 1 }, { index: 2 }] },
  });
  expect(retry.pulls.map(({ remotePath }) => remotePath)).toEqual([ACTIVE]);
});

test('disposal leaves a chunk an earlier attempt journaled on the host', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    hangPulls: [ACTIVE],
  });
  const handle = await reattachActive(recording);
  const finishing = handle.finish({ learned: undefined, record: () => {} });
  await expect.poll(() => recording.pulls.length).toBe(2);
  recording.binding.abort(new Error('binding closed'));
  await expect(finishing).rejects.toThrow('binding closed');

  // A late disposal of the same handle, as an abandoned acquisition or a start's fallback runs it.
  await handle.forceCleanup();
  expect(recording.files.exists(chunkPathAt(collectedRecordingPath(OUTPUT), 1))).toBe(true);
});

test('pulls nothing to judge a recorder whose state the device cannot prove', async () => {
  const recording = await deadOwnerRecording({ chunks: [ACTIVE], recorder: 'uncertain' });

  await reattachActive(recording);
  expect(recording.pulls).toEqual([]);
});

test.each([
  { caseName: 'is stopped, and the committed chunks exported', conclusive: true, settled: true },
  { caseName: 'that cannot be listed keeps the recording', conclusive: false, settled: false },
] as const)(
  'the recorder of an interrupted rotation on the original boot $caseName',
  async ({ conclusive, settled }) => {
    const recording = await deadOwnerRecording({
      chunks: [FIRST],
      recorder: 'owned-alive',
      pendingRemotePath: PENDING,
      pendingWriters: { writers: ['300'], conclusive },
    });

    const outcome = await settleAsClaimOwner(recording);
    expect(outcome.outcome).toBe(settled ? 'recovered' : 'retained');
    if (!settled) {
      expect(outcome.record).toMatchObject({ status: 'decoded', envelope: { lifecycle: 'open' } });
      expect(recording.log).toEqual([]);
      return;
    }
    expect(outcome.record).toMatchObject({
      status: 'decoded',
      envelope: {
        lifecycle: 'completed',
        metadata: { stopObservation: { recorder: 'confirmed' } },
      },
    });
    // The pending recorder stops first, the committed chunk is exported, and only then does anything
    // the recording left on the device go.
    expect(recording.log).toEqual([
      'stop 300',
      'stop 100',
      `pull ${FIRST}`,
      `rm ${FIRST}`,
      `rm ${PENDING}`,
    ]);
    expect(recording.files.exists(OUTPUT)).toBe(true);
  },
);

test('a recovered export leaves a file someone wrote at its output path in place', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    laterHostFiles: { [OUTPUT]: 'written by someone else' },
  });

  const finished = await (await reattachActive(recording)).finish();
  const sibling = '/tmp/capture.recovered-one.mp4';
  expect(finished).toMatchObject({ status: 'completed', result: { outPath: sibling } });
  expect(recording.files.files.get(OUTPUT)).toBe('written by someone else');
  expect(recording.files.files.get(sibling)).toBe('pulled');
});

test('a recovered export settles on the next free sibling', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    laterHostFiles: { [OUTPUT]: 'theirs', '/tmp/capture.recovered-one.mp4': 'also theirs' },
  });

  await expect((await reattachActive(recording)).finish()).resolves.toMatchObject({
    result: { outPath: '/tmp/capture.recovered-one-2.mp4' },
  });
});

/** A replacement device on the serial: no evidence of this recording, and a boot after it ran. */
async function replacedDevice(collected: boolean) {
  let bootedAtMs = 0;
  let replaced = false;
  const files = recordingFileStore();
  const deviceCalls: string[] = [];
  let manifest = '';
  const runtime = await bindAndroidScreenRecordingRuntime({
    host: recordingHost({
      files,
      writeManifest: async ({ contents }: { contents: string }) => {
        manifest = contents;
      },
      readManifest: async () =>
        manifest && !replaced
          ? { status: 'read' as const, contents: manifest }
          : { status: 'missing' as const },
      observeBootTimeMs: async () => ({ observed: true, bootedAtMs }),
      pullPlayable: async () => {
        deviceCalls.push('pull');
        return { stdout: '', stderr: '', exitCode: 0, playable: true };
      },
      remove: async () => {
        deviceCalls.push('remove');
        return true;
      },
      finalize: {
        sniff: async ({ outputPath }: { outputPath: string }) => {
          if (!files.files.has(outputPath)) throw new Error(`ENOENT ${outputPath}`);
        },
        complete: async () => ({}),
      },
    }),
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal: new AbortController().signal,
  });
  const started = await runtime.screenRecordingStart({ ...recordingInput(), outputPath: OUTPUT });
  bootedAtMs = (started.envelope.descriptor.body.recorderLiveAtMs as number) + 1;
  replaced = true;
  deviceCalls.length = 0;
  const collectedPath = collectedRecordingPath(OUTPUT);
  if (collected) files.files.set(collectedPath, 'pulled before the owner died');
  // What the owner's stop journaled before it died: the recorder stopped and its copy collected.
  const metadata: JsonObject = {
    phase: 'completing',
    stopObservation: { recorder: 'confirmed' },
    stoppedAtMs: 5,
    androidCollectedChunks: 1,
    collectedPath,
  };
  return {
    runtime,
    envelope: { ...started.envelope, metadata },
    files,
    deviceCalls,
    metadata,
  };
}

test('finishes a replaced device recording from the copy its stop collected on the host', async () => {
  const replaced = await replacedDevice(true);

  const reattached = await replaced.runtime.screenRecordingReattach({
    envelope: replaced.envelope,
  });
  expect(reattached.status).toBe('active');
  if (reattached.status !== 'active') return;
  const finished = await reattached.handle.finish({
    learned: replaced.metadata,
    record: () => {},
  });
  expect(finished).toMatchObject({
    status: 'completed',
    result: { outPath: OUTPUT, stopObservation: { recorder: 'confirmed' } },
  });
  if (finished.status === 'completed')
    expect(finished.result).not.toHaveProperty('nativePathDisposition');
  expect(replaced.files.files.get(OUTPUT)).toBe('pulled before the owner died');
  expect(replaced.deviceCalls).toEqual([]);
});

test('a replaced device recording exported from the host leaves a later file in place', async () => {
  const replaced = await replacedDevice(true);
  replaced.files.files.set(OUTPUT, 'written later');

  const reattached = await replaced.runtime.screenRecordingReattach({
    envelope: replaced.envelope,
  });
  if (reattached.status !== 'active') throw new Error('expected an active recording');
  await expect(
    reattached.handle.finish({ learned: replaced.metadata, record: () => {} }),
  ).resolves.toMatchObject({ result: { outPath: '/tmp/capture.recovered-one.mp4' } });
  expect(replaced.files.files.get(OUTPUT)).toBe('written later');
});

test('settles a replaced device recording whose collected copy is gone', async () => {
  const replaced = await replacedDevice(false);

  await expect(
    replaced.runtime.screenRecordingReattach({ envelope: replaced.envelope }),
  ).resolves.toEqual({ status: 'missing' });
  expect(replaced.deviceCalls).toEqual([]);
});

test('settles a replaced device recording whose stop never collected a copy', async () => {
  const replaced = await replacedDevice(true);
  const { collectedPath: _none, ...metadata } = replaced.metadata;

  await expect(
    replaced.runtime.screenRecordingReattach({ envelope: { ...replaced.envelope, metadata } }),
  ).resolves.toEqual({ status: 'missing' });
});

test('settles a replaced device recording whose stop journaled no chunk count', async () => {
  const replaced = await replacedDevice(true);
  const { androidCollectedChunks: _none, ...metadata } = replaced.metadata;

  await expect(
    replaced.runtime.screenRecordingReattach({ envelope: { ...replaced.envelope, metadata } }),
  ).resolves.toEqual({ status: 'missing' });
});

test('the collected chunk count is journaled with the collected copy', async () => {
  const recording = await deadOwnerRecording({ chunks: [FIRST, ACTIVE], recorder: 'missing' });
  const facts: JsonObject[] = [];
  await (
    await reattachActive(recording)
  ).finish({ learned: undefined, record: (fact) => facts.push(fact) });

  const collectedAt = facts.findIndex((fact) => 'collectedPath' in fact);
  const countedAt = facts.findIndex((fact) => fact.androidCollectedChunks === 2);
  expect(countedAt).toBeGreaterThanOrEqual(0);
  expect(countedAt).toBeLessThan(collectedAt);
});

test('a recovered export refuses a file written at its path after it chose that path', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    writtenAfterCheck: { [OUTPUT]: 'written meanwhile' },
  });

  await expect((await reattachActive(recording)).finish()).rejects.toMatchObject({
    code: 'EEXIST',
  });
  expect(recording.files.files.get(OUTPUT)).toBe('written meanwhile');
});

test('a gone active artifact still leaves the earlier chunks to export', async () => {
  const recording = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    absent: [ACTIVE],
  });

  await expect((await reattachActive(recording)).finish()).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: OUTPUT },
  });
  expect(recording.pulls.map(({ remotePath }) => remotePath)).toEqual([FIRST]);
});

test('a live stop journals the collected chunk count beside its collected copy', async () => {
  const runtime = await bindAndroidScreenRecordingRuntime({
    host: recordingHost({ files: recordingFileStore() }),
    device: androidRecordingDevice,
    owner: localRuntimeOwner('android'),
    signal: new AbortController().signal,
  });
  const started = await runtime.screenRecordingStart({ ...recordingInput(), outputPath: OUTPUT });
  const facts: JsonObject[] = [];

  await started.pendingHandle
    .transfer()
    .finish({ learned: undefined, record: (fact) => facts.push(fact) });
  const countedAt = facts.findIndex((fact) => fact.androidCollectedChunks === 1);
  expect(countedAt).toBeGreaterThanOrEqual(0);
  expect(countedAt).toBeLessThan(facts.findIndex((fact) => 'collectedPath' in fact));
});

test('a retry reports the stop an earlier attempt made, at the time it made it', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'owned-alive',
    hangPulls: [ACTIVE],
  });
  const facts: JsonObject = {};
  const journal = () => ({
    learned: { ...facts },
    record: (fact: JsonObject) => Object.assign(facts, fact),
  });
  const first = (await reattachActive(recording)).finish(journal());
  await expect.poll(() => recording.pulls.length).toBe(1);
  const stoppedAtMs = facts.stoppedAtMs;
  recording.binding.abort(new Error('binding closed'));
  await expect(first).rejects.toThrow('binding closed');

  // The recorder this attempt stopped is gone when the next one looks.
  const retry = await deadOwnerRecording({ chunks: [ACTIVE], recorder: 'missing' });
  const finished = await (await reattachActive(retry)).finish(journal());
  expect(finished).toMatchObject({ result: { stopObservation: { recorder: 'confirmed' } } });
  if (finished.status === 'completed') expect(finished.result.warning).toBeUndefined();
  expect(typeof stoppedAtMs).toBe('number');
  expect(facts.stoppedAtMs).toBe(stoppedAtMs);
});

test.each([
  { caseName: 'stops growing is one failed attempt, then retried', grows: false, pulls: 2 },
  { caseName: 'keeps growing is left to finish', grows: true, pulls: 1 },
])('a recovered pull whose copy $caseName', async ({ grows, pulls }) => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  try {
    const recording = await deadOwnerRecording({ chunks: [ACTIVE], recorder: 'missing' });
    const handle = await reattachActive(recording);
    recording.stallNextPulls(1);
    const finishing = handle.finish();
    const target = collectedRecordingPath(OUTPUT);
    for (let second = 0; second < 60; second += 1) {
      if (grows) recording.files.files.set(target, 'x'.repeat(second + 1));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(recording.pulls).toHaveLength(pulls);
    if (grows) recording.binding.abort(new Error('test over'));
    else await expect(finishing).resolves.toMatchObject({ status: 'completed' });
    if (grows) await expect(finishing).rejects.toThrow('test over');
  } finally {
    vi.useRealTimers();
  }
});

test('a replacement device finishes what an earlier release collected, naming what it lacks', async () => {
  const facts: JsonObject = {};
  const journal = () => ({
    learned: { ...facts },
    record: (fact: JsonObject) => Object.assign(facts, fact),
  });
  const partial = await deadOwnerRecording({
    chunks: [FIRST, ACTIVE],
    recorder: 'missing',
    playable: [FIRST],
    undecided: [ACTIVE],
  });
  await expect((await reattachActive(partial)).finish(journal())).rejects.toThrow(
    'could not be read',
  );

  const replaced = await replacedDevice(false);
  for (const [filePath, contents] of partial.files.files)
    replaced.files.files.set(filePath, contents);
  const reattached = await replaced.runtime.screenRecordingReattach({
    envelope: { ...replaced.envelope, metadata: { ...facts } },
  });
  if (reattached.status !== 'active') throw new Error(`expected active, got ${reattached.status}`);
  await expect(reattached.handle.finish(journal())).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: OUTPUT, warning: expect.stringContaining('chunk 2 was collected') },
  });
  expect(replaced.deviceCalls).toEqual([]);
});

test('a live stop that collected every chunk is exported from that copy, never recounted', async () => {
  const recording = await deadOwnerRecording({ chunks: [FIRST, ACTIVE], recorder: 'missing' });
  const collected = collectedRecordingPath(OUTPUT);
  recording.files.files.set(chunkPathAt(collected, 1), 'first');
  recording.files.files.set(chunkPathAt(collected, 2), 'second');
  const counts: unknown[] = [];

  await expect(
    (await reattachActive(recording)).finish({
      learned: {
        stopObservation: { recorder: 'confirmed' },
        stoppedAtMs: 5,
        collectedPath: collected,
        androidCollectedChunks: 2,
      },
      record: (fact) => {
        if ('androidCollectedChunks' in fact) counts.push(fact.androidCollectedChunks);
      },
    }),
  ).resolves.toMatchObject({
    status: 'completed',
    result: { chunks: [{ index: 1 }, { index: 2 }] },
  });
  expect(recording.pulls).toEqual([]);
  expect(counts.every((count) => count === 2)).toBe(true);
});

test('a retry replaces the partial export it journaled, and only that one', async () => {
  const recording = await deadOwnerRecording({
    chunks: [ACTIVE],
    recorder: 'missing',
    laterHostFiles: { [OUTPUT]: 'cut short' },
  });

  await expect(
    (await reattachActive(recording)).finish({
      learned: { androidRecoveredExportPath: OUTPUT },
      record: () => {},
    }),
  ).resolves.toMatchObject({ result: { outPath: OUTPUT } });
  expect(recording.files.files.get(OUTPUT)).toBe('pulled');
});
