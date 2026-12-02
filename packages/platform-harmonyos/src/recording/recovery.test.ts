import { expect, test, vi } from 'vitest';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createHarmonyLiveRecordings, createHarmonyScreenRecordingOperations } from './runtime.ts';
import {
  harmonyCommandSuccess,
  harmonyDevice,
  harmonyRecordingHost,
  harmonyRecordingInput,
} from './runtime.fixtures.ts';

test('rejects incoherent recovery paths before stop or removal', async () => {
  const stop = vi.fn(async () => harmonyCommandSuccess());
  const remove = vi.fn(async () => true);
  const operations = createHarmonyScreenRecordingOperations({
    liveRecordings: createHarmonyLiveRecordings(),
    host: harmonyRecordingHost({ stop, remove }),
    device: harmonyDevice,
    owner: localRuntimeOwner('harmonyos'),
    signal: new AbortController().signal,
  });
  const started = await operations.screenRecordingStart(harmonyRecordingInput());
  stop.mockClear();
  remove.mockClear();
  const corruptEnvelope = {
    ...started.envelope,
    descriptor: {
      ...started.envelope.descriptor,
      body: {
        ...started.envelope.descriptor.body,
        remotePath: '/data/local/tmp/unrelated.mp4',
      },
    },
  };

  await expect(
    operations.screenRecordingCleanup({ envelope: corruptEnvelope }),
  ).resolves.toMatchObject({ status: 'cleanup-pending' });
  expect(stop).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

test('recreated cleanup never stops or removes an unproven recorder', async () => {
  const stop = vi.fn(async () => harmonyCommandSuccess());
  const remove = vi.fn(async () => true);
  const removeMedia = vi.fn(async () => true);
  const host = harmonyRecordingHost({ stop, remove, removeMedia });
  const bind = () =>
    createHarmonyScreenRecordingOperations({
      liveRecordings: createHarmonyLiveRecordings(),
      host,
      device: harmonyDevice,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
  const started = await bind().screenRecordingStart(harmonyRecordingInput());
  stop.mockClear();
  remove.mockClear();
  removeMedia.mockClear();

  // A restarted daemon holds none of the recordings an earlier one started.
  const restarted = bind();
  await expect(
    restarted.screenRecordingCleanup({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'cleanup-pending', reason: 'manual-recovery-required' });
  await expect(
    restarted.screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'unreattachable', reason: 'transport-not-reattachable' });
  expect(stop).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(removeMedia).not.toHaveBeenCalled();
});

/**
 * A close that could not confirm the device removals drops its session, but the process that started
 * the recording still holds it: the next stop reattaches to that handle and repeats only the removals.
 */
test('a recording whose cleanup a closed session left owed is finished by the same process', async () => {
  let listing: 'present' | 'absent' = 'present';
  const stageMedia = vi.fn(async () => true);
  const host = harmonyRecordingHost({ stageMedia, stagedPresence: async () => listing });
  const liveRecordings = createHarmonyLiveRecordings();
  const bind = () =>
    createHarmonyScreenRecordingOperations({
      liveRecordings,
      host,
      device: harmonyDevice,
      owner: localRuntimeOwner('harmonyos'),
      signal: new AbortController().signal,
    });
  const started = await bind().screenRecordingStart(harmonyRecordingInput());
  await expect(started.pendingHandle.transfer().finish()).resolves.toMatchObject({
    status: 'cleanup-pending',
  });
  const staged = stageMedia.mock.calls.length;

  listing = 'absent';
  const reattached = await bind().screenRecordingReattach({ envelope: started.envelope });
  if (reattached.status !== 'active') throw new Error('Expected the owed recording to reattach');
  await expect(reattached.handle.finish()).resolves.toMatchObject({ status: 'completed' });
  // The retry repeats only the removals: nothing is staged or exported again.
  expect(stageMedia).toHaveBeenCalledTimes(staged);
  // Once its cleanup is confirmed, the process no longer holds it.
  await expect(
    bind().screenRecordingReattach({ envelope: started.envelope }),
  ).resolves.toMatchObject({ status: 'unreattachable' });
});
