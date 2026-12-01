import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { JsonObject } from '@agent-device/contracts/client';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { screenRecordingDurableResource } from '@agent-device/capture-kit/screen-recording-session-resource';
import { SCREEN_RECORDING_OUTPUT_REASONS } from '@agent-device/contracts/screen-recording-runtime';

import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createHarmonyScreenRecordingOperations, harmonyScreenRecordingFacts } from './runtime.ts';
import {
  harmonyCommandSuccess as success,
  harmonyDevice as device,
  harmonyRecordingHost as harmonyHost,
  harmonyRecordingInput as input,
} from './runtime.fixtures.ts';
import { mkdtempForTestSync } from '../__tests__/tmp-dir.ts';

test('runs whole-screen capture and finalizes through the closed Harmony host', async () => {
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost(),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart({
    sessionId: 'one',
    outputPath: '/tmp/harmony.mp4',
    scope: 'device',
    showTouches: true,
    hideTouchesRequested: false,
    recordOnlySession: false,
    fence: { token: 'fence', generation: 1 },
  });
  await assert.doesNotReject(async () => await started.pendingHandle.transfer().finish());
});

test('keeps HarmonyOS recording physical-device-only', () => {
  assert.deepEqual(harmonyScreenRecordingFacts({ ...device, kind: 'emulator' }), {
    available: false,
    reason: 'unsupported-device-kind',
    hint: 'HarmonyOS recording is supported on physical devices only.',
  });
});

test.each([
  [{ scope: 'app' as const }, 'HarmonyOS recording captures the whole physical-device screen'],
  [{ fps: 30 }, 'HarmonyOS recordings do not support --fps'],
  [{ exportQuality: 'high' as const }, 'HarmonyOS recordings do not support --quality'],
  [{ hideTouchesRequested: true }, 'HarmonyOS recordings do not support --hide-touches'],
])(
  'rejects unsupported HarmonyOS recording option %# before starting',
  async (override, message) => {
    const start = async () => {
      throw new Error('must not start');
    };
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({ start }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    await expect(
      operations.screenRecordingStart({
        sessionId: 'one',
        outputPath: '/tmp/harmony.mp4',
        scope: 'device',
        showTouches: true,
        hideTouchesRequested: false,
        recordOnlySession: false,
        fence: { token: 'fence', generation: 1 },
        ...override,
      }),
    ).rejects.toThrow(message);
  },
);

test('forced cleanup stops the recorder and removes exact media before reporting cleaned', async () => {
  const calls: string[] = [];
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      stop: async () => {
        calls.push('stop');
        return success();
      },
      remove: async () => {
        calls.push('remove');
        return true;
      },
      findMedia: async () => {
        calls.push('findMedia');
        return 'file://media/video';
      },
      removeMedia: async () => {
        calls.push('removeMedia');
        return true;
      },
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  await expect(started.pendingHandle.transfer().forceCleanup()).resolves.toEqual({
    status: 'cleaned',
  });
  expect(calls).toEqual(['stop', 'remove', 'findMedia', 'removeMedia']);

  calls.length = 0;
  await expect(
    operations.screenRecordingCleanup({ envelope: started.envelope }),
  ).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'manual-recovery-required',
  });
  expect(calls).toEqual([]);
});

test('stop failure keeps Harmony cleanup pending', async () => {
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      stop: async () => ({ stdout: 'ability failed', stderr: '', exitCode: 0 }),
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());

  await expect(started.pendingHandle.transfer().forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
});

test.each([
  ['staging artifact', false, true],
  ['media artifact', true, false],
] as const)(
  'keeps cleanup pending when %s deletion is not confirmed',
  async (_label, removeStaging, removeMedia) => {
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        remove: async () => removeStaging,
        findMedia: async () => 'file://media/video',
        removeMedia: async () => removeMedia,
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    const started = await operations.screenRecordingStart(input());

    await expect(started.pendingHandle.transfer().forceCleanup()).resolves.toMatchObject({
      status: 'cleanup-pending',
      reason: 'cleanup-unconfirmed',
    });
  },
);

test('retries a failed media lookup without toggling the stopped recorder again', async () => {
  const findMedia = vi.fn(async () => 'file://media/video');
  findMedia.mockRejectedValueOnce(new Error('HDC disconnected'));
  const stop = vi.fn(async () => success());
  const removeMedia = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ findMedia, stop, removeMedia }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  const handle = started.pendingHandle.transfer();

  await expect(handle.forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  expect(stop).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledWith(device, 'file://media/video');
});

test('retries zero-byte Harmony staging and retains media when finalization fails', async () => {
  let sizeReads = 0;
  const sizes = [0, 0, 12, 12] as const;
  const removeMedia = vi.fn(async () => true);
  const stageMedia = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      stageMedia,
      stagedFileSize: async () => sizes[sizeReads++] ?? 12,
      removeMedia,
      complete: async () => {
        throw new Error('unplayable output');
      },
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());

  await expect(started.pendingHandle.transfer().finish()).rejects.toThrow('unplayable output');
  expect(stageMedia).toHaveBeenCalledTimes(4);
  expect(removeMedia).not.toHaveBeenCalled();
});

test('requires two fresh size samples after a failed staging probe', async () => {
  const stagedFileSize = vi
    .fn(async () => 12)
    .mockResolvedValueOnce(12)
    .mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'HDC reported a failure'));
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ stagedFileSize }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  await expect(started.pendingHandle.transfer().finish()).resolves.toMatchObject({
    status: 'completed',
  });
  expect(stagedFileSize).toHaveBeenCalledTimes(4);
});

test.each([
  { outcome: 'repeated HDC failures', details: undefined, attempts: 40 },
  { outcome: 'an HDC timeout', details: { timeoutMs: 15_000 }, attempts: 1 },
])(
  'removes partial staging after $outcome and preserves library media',
  async ({ details, attempts }) => {
    const failure = new AppError('COMMAND_FAILED', 'HDC reported a failure', details);
    const staging: string[] = [];
    const stageMedia = vi.fn(
      async (_device: DeviceInfo, { remotePath }: { remotePath: string }) => {
        staging.push(remotePath);
        throw failure;
      },
    );
    const removeMedia = vi.fn(async () => true);
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        stageMedia,
        remove: async (_device, remotePath) => {
          if (staging.at(-1) === remotePath) staging.pop();
          return true;
        },
        removeMedia,
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    const started = await operations.screenRecordingStart(input());
    await expect(started.pendingHandle.transfer().finish()).rejects.toBe(failure);
    expect(stageMedia).toHaveBeenCalledTimes(attempts);
    expect(staging).toEqual([]);
    expect(removeMedia).not.toHaveBeenCalled();
  },
);

test('stops staging when the initial staging removal times out', async () => {
  const failure = new AppError('COMMAND_FAILED', 'HDC reported a failure', { timeoutMs: 15_000 });
  const remove = vi.fn(async () => true).mockRejectedValueOnce(failure);
  const stageMedia = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ remove, stageMedia }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  await expect(started.pendingHandle.transfer().finish()).rejects.toBe(failure);
  expect(stageMedia).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledTimes(2);
});

test('reports unconfirmed completed-artifact cleanup without clobbering finalizer warnings', async () => {
  const complete = vi.fn(async () => ({ warning: 'finalizer warning.' }));
  const removeMedia = vi.fn(async () => false);
  const remove = vi.fn(async () => true);
  const stop = vi.fn(async () => success());
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      remove,
      removeMedia,
      complete,
      stop,
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());

  const handle = started.pendingHandle.transfer();
  await expect(handle.finish()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  remove.mockClear();
  removeMedia.mockResolvedValueOnce(true);
  await expect(handle.finish()).resolves.toMatchObject({
    result: { nativePathDisposition: 'retired', warning: 'finalizer warning.' },
  });
  expect(remove).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledTimes(2);
});

test('a fresh handle resumes acknowledged stop and then retires a checkpointed export', async () => {
  const outputPath = path.join(mkdtempForTestSync('harmony-recovery-'), 'record.mp4');
  const stop = vi.fn(async () => success());
  const complete = vi.fn(async () => {
    fs.writeFileSync(outputPath, 'export');
    return {};
  });
  const removeMedia = vi.fn(async () => true).mockResolvedValueOnce(false);
  const findMedia = vi
    .fn(async () => 'file://media/video')
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'disconnected', { reason: 'transport-failed' }),
    );
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ stop, complete, removeMedia, findMedia }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input({ outputPath }));
  const metadata: JsonObject = {};
  const progress = {
    learned: metadata,
    record: (fact: JsonObject) => {
      Object.assign(metadata, fact);
    },
  };
  const recover = async () => {
    const recovered = await operations.screenRecordingReattach({
      envelope: { ...started.envelope, metadata },
    });
    assert.equal(recovered.status, 'active');
    await recovered.handle[Symbol.asyncDispose]();
    return recovered.handle;
  };
  await expect(started.pendingHandle.transfer().finish(progress)).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'transport-failed',
  });
  await expect((await recover()).finish(progress)).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  expect(metadata.harmonyStagingRemoved).toBe(true);
  await expect((await recover()).finish(progress)).resolves.toMatchObject({
    status: 'completed',
    result: { outPath: outputPath, nativePathDisposition: 'retired' },
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledTimes(2);
});

test.each([
  { lostExport: 'missing', source: 'library' },
  { lostExport: 'unreadable', source: 'staging' },
])(
  'recovers a $lostExport checkpointed export from $source before cleanup',
  async ({ lostExport, source }) => {
    const sessionsDir = mkdtempForTestSync('harmony-recover-export-');
    const sessionDir = path.join(sessionsDir, 'one');
    const outputPath = path.join(sessionsDir, 'record.mp4');
    const { store, finishLive, forceCleanupLive, recoverOne } = screenRecordingDurableResource;
    const resourcePath = store.resolvePath(sessionDir);
    const mediaUri = 'file://media/video';
    let libraryPresent = true;
    let stagingPresent = false;
    let localWriteFails = false;
    const stop = vi.fn(async () => success());
    const complete = vi.fn(async () => {
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('recording');
      return {};
    });
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        stop,
        complete,
        sniff: async () => {
          if (fs.readFileSync(outputPath, 'utf8') !== 'recording') {
            throw new AppError('COMMAND_FAILED', 'Unreadable video', {
              reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason,
            });
          }
        },
        prepare: async () => fs.rmSync(outputPath, { force: true }),
        findMedia: async () => (libraryPresent ? mediaUri : undefined),
        stageMedia: async () => {
          stagingPresent = libraryPresent;
          return stagingPresent;
        },
        stagedFileSize: async () => (stagingPresent ? 9 : undefined),
        pull: async () => {
          expect(stagingPresent).toBe(true);
          fs.writeFileSync(outputPath, 'recording');
          return { stdout: '', stderr: '', exitCode: localWriteFails ? 1 : 0 };
        },
        remove: async () => {
          if (source === 'staging' && complete.mock.calls.length === 1) return false;
          stagingPresent = false;
          return true;
        },
        removeMedia: async () => {
          if (source === 'library' && complete.mock.calls.length === 1) return false;
          libraryPresent = false;
          return true;
        },
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
    const started = await operations.screenRecordingStart(input({ outputPath }));
    const active = { handle: started.pendingHandle.transfer(), envelope: started.envelope };
    store.write(resourcePath, active.envelope);
    const binding = {
      address: 'one',
      sessionDir,
      read: () => active,
      assertAdoptable: () => {},
      canPersist: () => true,
      adopt: () => {},
      clear: () => 'cleared' as const,
    };
    const recover = () =>
      recoverOne(
        {
          sessionsDir,
          scope: {
            signal: new AbortController().signal,
            diagnostics: { emit: () => {} },
            progress: { report: () => {} },
          },
          acquireControl: async () => ({
            reattach: (envelope) => operations.screenRecordingReattach({ envelope }),
            cleanup: (envelope) => operations.screenRecordingCleanup({ envelope }),
            [Symbol.asyncDispose]: async () => {},
          }),
          onDiagnostic: () => {},
        },
        resourcePath,
      );

    await expect(finishLive({ binding, intent: 'capture' })).rejects.toMatchObject({
      details: { reason: 'cleanup-unconfirmed' },
    });
    if (lostExport === 'missing') fs.unlinkSync(outputPath);
    else fs.writeFileSync(outputPath, 'unreadable');
    await expect(forceCleanupLive({ binding })).rejects.toMatchObject({
      details: { reason: 'cleanup-unconfirmed' },
    });

    if (source === 'library') {
      libraryPresent = false;
      await expect(recover()).resolves.toBe('retained');
      expect(store.read(resourcePath)).toMatchObject({
        status: 'decoded',
        envelope: {
          lifecycle: 'open',
          metadata: {
            cleanupPendingReason: 'manual-recovery-required',
            completion: { outPath: outputPath },
          },
        },
      });
      libraryPresent = true;
    }

    localWriteFails = true;
    await expect(recover()).resolves.toBe('retained');
    expect(store.read(resourcePath)).toMatchObject({
      status: 'decoded',
      envelope: {
        lifecycle: 'open',
        metadata: {
          harmonyStoppedFile: active.envelope.descriptor.body.fileName,
          completion: null,
        },
      },
    });
    expect(libraryPresent).toBe(source === 'library');
    expect(stagingPresent).toBe(source === 'staging');

    localWriteFails = false;
    await expect(recover()).resolves.toBe('recovered');
    expect(store.read(resourcePath)).toMatchObject({
      status: 'decoded',
      envelope: {
        lifecycle: 'completed',
        metadata: {
          completion: { outPath: outputPath, nativePathDisposition: 'retired' },
          harmonyStagingRemoved: true,
          harmonyMediaRemoved: true,
        },
      },
    });
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('recording');
    expect(stop).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(libraryPresent).toBe(false);
    expect(stagingPresent).toBe(false);
  },
);

test('compensates finalizer failure without stopping the native recorder twice', async () => {
  const stop = vi.fn(async () => success());
  const removeMedia = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      stop,
      findMedia: async () => 'file://media/video',
      stagedFileSize: async () => 12,
      removeMedia,
      complete: async () => {
        throw new Error('finalizer failed after Harmony stop');
      },
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(input());
  const handle = started.pendingHandle.transfer();

  await expect(handle.finish()).rejects.toThrow('finalizer failed after Harmony stop');
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  expect(stop).toHaveBeenCalledOnce();
  expect(removeMedia).toHaveBeenCalledOnce();
});

test('cancellation after Harmony acquisition stops the recorder and preserves its reason', async () => {
  const controller = new AbortController();
  const reason = new Error('cancel Harmony acquisition');
  const stop = vi.fn(async () => success());
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({
      start: async () => {
        controller.abort(reason);
        return success();
      },
      stop,
    }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: controller.signal,
  });

  await expect(operations.screenRecordingStart(input())).rejects.toBe(reason);
  expect(stop).toHaveBeenCalledOnce();
});

test.each(['rejected', 'refused'])(
  'cancellation during a %s Harmony start does not toggle an unacknowledged recorder',
  async (failure) => {
    const controller = new AbortController();
    const reason = new Error('cancelled during HDC start');
    const stop = vi.fn(async () => success());
    const operations = createHarmonyScreenRecordingOperations({
      host: harmonyHost({
        start: async () => {
          controller.abort(reason);
          if (failure === 'rejected') throw new Error('different transport rejection');
          return { stdout: '', stderr: 'refused', exitCode: 1 };
        },
        stop,
      }),
      device,
      owner: localRuntimeOwner('harmonyos'),
      signal: controller.signal,
    });

    await expect(operations.screenRecordingStart(input())).rejects.toBe(reason);
    expect(stop).not.toHaveBeenCalled();
  },
);

test('invalid Harmony options leave an existing output untouched', async () => {
  const root = mkdtempForTestSync('agent-device-harmony-output-');
  const outputPath = path.join(root, 'capture.mp4');
  fs.writeFileSync(outputPath, 'keep me');
  const prepare = vi.fn(async (pathname: string) => fs.rmSync(pathname, { force: true }));
  const operations = createHarmonyScreenRecordingOperations({
    host: harmonyHost({ prepare }),
    device,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });

  await expect(
    operations.screenRecordingStart({ ...input(), outputPath, fps: 30 }),
  ).rejects.toThrow('HarmonyOS recordings do not support --fps');
  expect(prepare).not.toHaveBeenCalled();
  expect(fs.readFileSync(outputPath, 'utf8')).toBe('keep me');
});
