import { expect, test, vi } from 'vitest';
import type {
  AppleRunnerRecordingRetirement,
  AppleScreenRecordingRunnerRequest,
} from '@agent-device/contracts/screen-recording-runtime-host';
import type { JsonObject } from '@agent-device/contracts/client';
import { readStopCheckpoints } from '@agent-device/capture-kit/recording-stop-sequence';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createAppleScreenRecordingOperations } from './runtime.ts';
import {
  appleRecordingHost as appleHost,
  coreDevice,
  runnerAnswer,
  recordingInput as input,
  recordingOutputPath,
} from './runtime.fixtures.ts';

test('a runner recording completes only once the runner removed its device file', async () => {
  const files = recordingFileStore();
  const journal: JsonObject = {};
  const progress = Object.freeze({
    learned: journal,
    record: (fact: JsonObject) => Object.assign(journal, fact),
  });
  const stop = vi.fn();
  const retrieve = vi.fn(async (_device: DeviceInfo, _remotePath: string, outputPath: string) => {
    files.files.set(outputPath, 'fake-video');
  });
  let retirement: AppleRunnerRecordingRetirement = 'runner-update-required';
  const retire = vi.fn(async () => {
    // The export is journaled before the device file goes, so a retry never exports again, even
    // when the finalizer (this double's default) reports nothing else.
    expect(readStopCheckpoints(journal).finalization).toBeDefined();
    return retirement;
  });
  const operations = createAppleScreenRecordingOperations({
    host: appleHost({
      files,
      apple: {
        runRunner: async (_device: DeviceInfo, request: AppleScreenRecordingRunnerRequest) => {
          if (request.kind === 'stop') stop();
          return request.kind === 'retire' ? { retirement: await retire() } : runnerAnswer(request);
        },
        retrieveRunnerRecording: retrieve,
      },
    }),
    device: coreDevice,
    owner: localRuntimeOwner('apple'),
    signal: new AbortController().signal,
  });
  // A remote caller's path holds nothing until a stop delivers the export, so a refusal never names it.
  const handle = (
    await operations.screenRecordingStart({
      ...input(),
      clientOutputPath: '/client/capture.mp4',
    })
  ).pendingHandle.transfer();

  // A runner build without the removal command keeps the export and never reports clean.
  await expect(handle.finish(progress)).resolves.toEqual({
    status: 'cleanup-pending',
    reason: 'runner-update-required',
    message: expect.stringContaining(`The export at ${recordingOutputPath()} is kept`),
  });
  expect(files.exists(recordingOutputPath())).toBe(true);
  expect(files.exists('/client/capture.mp4')).toBe(false);

  retirement = 'removed';
  await expect(handle.finish(progress)).resolves.toMatchObject({
    status: 'completed',
    result: {
      outPath: recordingOutputPath(),
      stopObservation: { recorder: 'confirmed' },
      nativePathDisposition: 'retired',
    },
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(retrieve).toHaveBeenCalledOnce();
  expect(retire).toHaveBeenCalledTimes(2);
});

test.each([
  { retirement: 'container-unproven', reason: 'manual-recovery-required' },
  { retirement: 'other-container', reason: 'manual-recovery-required' },
] as const)(
  'a runner recording refused as $retirement keeps the export without promising a retry',
  async ({ retirement, reason }) => {
    const files = recordingFileStore();
    const journal: JsonObject = {};
    const progress = Object.freeze({
      learned: journal,
      record: (fact: JsonObject) => Object.assign(journal, fact),
    });
    const operations = createAppleScreenRecordingOperations({
      host: appleHost({
        files,
        apple: {
          runRunner: async (_device: DeviceInfo, request: AppleScreenRecordingRunnerRequest) =>
            request.kind === 'retire' ? { retirement } : runnerAnswer(request),
          retrieveRunnerRecording: async (
            _device: DeviceInfo,
            _remotePath: string,
            outputPath: string,
          ) => {
            files.files.set(outputPath, 'fake-video');
          },
        },
      }),
      device: coreDevice,
      owner: localRuntimeOwner('apple'),
      signal: new AbortController().signal,
    });
    const handle = (await operations.screenRecordingStart(input())).pendingHandle.transfer();

    // No later stop can remove this copy, so the refusal says what to do instead.
    const outcome = await handle.finish(progress);
    expect(outcome).toMatchObject({
      status: 'cleanup-pending',
      reason,
      message: expect.stringContaining(
        `The export at ${recordingOutputPath()} is kept, but record stop cannot remove the device copy`,
      ),
    });
    expect(outcome).not.toMatchObject({ message: expect.stringContaining('next record stop') });
    expect(files.exists(recordingOutputPath())).toBe(true);
  },
);

test('cleanup of a runner recording confirms only what the runner answered about its file', async () => {
  let retirement: AppleRunnerRecordingRetirement = 'runner-update-required';
  const operations = createAppleScreenRecordingOperations({
    host: appleHost({
      apple: {
        runRunner: async (_device: DeviceInfo, request: AppleScreenRecordingRunnerRequest) =>
          runnerAnswer(request, retirement),
      },
    }),
    device: coreDevice,
    owner: localRuntimeOwner('apple'),
    signal: new AbortController().signal,
  });
  const handle = (await operations.screenRecordingStart(input())).pendingHandle.transfer();

  await expect(handle.forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'runner-update-required',
  });
  retirement = 'ownership-lost';
  await expect(handle.forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'ownership-fence-lost',
  });
  retirement = 'other-container';
  await expect(handle.forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'manual-recovery-required',
  });
  retirement = 'container-unproven';
  await expect(handle.forceCleanup()).resolves.toMatchObject({
    status: 'cleanup-pending',
    reason: 'manual-recovery-required',
  });
  retirement = 'absent';
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'already-missing' });
});

test('an invalidated runner recording whose stop was acknowledged still removes its device file', async () => {
  const operations = createAppleScreenRecordingOperations({
    host: appleHost(),
    device: coreDevice,
    owner: localRuntimeOwner('apple'),
    signal: new AbortController().signal,
  });
  const handle = (
    await operations.screenRecordingStart(input({ showTouches: true }))
  ).pendingHandle.transfer();
  handle.invalidate('runner restarted');

  await expect(handle.finish()).resolves.toMatchObject({
    status: 'completed',
    result: {
      // Losing the session that held the recorder says nothing about who stopped writing, while the
      // file the runner left on the device is still there to be retired.
      stopObservation: { recorder: 'lost', why: 'owner-session-lost' },
      nativePathDisposition: 'retired',
      overlayWarning: 'overlay unavailable: runner restarted',
    },
  });
});
