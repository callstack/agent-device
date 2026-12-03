import assert from 'node:assert/strict';
import { bindTestCommandHost, createLiveTestHostEnvironment } from '@agent-device/test-kit';
import { beforeEach, test, vi } from 'vitest';
import { overlaySavedRecording } from '@agent-device/capture-kit/recording-overlay';
import type { ArtifactAdapter, FileInputRef } from '@agent-device/contracts/artifact-adapter';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { createAgentDevice } from '../../../runtime.ts';

bindTestCommandHost();

vi.mock('@agent-device/capture-kit/recording-overlay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/capture-kit/recording-overlay')>()),
  overlaySavedRecording: vi.fn(),
}));

const mockOverlay = vi.mocked(overlaySavedRecording);

let reserved: { path: string; cleaned: boolean; published: boolean }[] = [];

const artifacts = {
  resolveInput: async (ref: FileInputRef) => ({
    path: ref.kind === 'path' ? ref.path : `/tmp/uploaded/${ref.id}.mp4`,
  }),
  reserveOutput: async (ref, options) => {
    const path = ref?.kind === 'path' ? ref.path : `/tmp/${options.field}${options.ext}`;
    const reservation = { path, cleaned: false, published: false };
    reserved.push(reservation);
    return {
      path,
      visibility: options.visibility ?? 'client-visible',
      publish: async () => {
        reservation.published = true;
        return undefined;
      },
      cleanup: async () => {
        reservation.cleaned = true;
      },
    };
  },
  createTempFile: async (options) => ({
    path: `/tmp/${options.prefix}${options.ext}`,
    visibility: 'internal' as const,
    cleanup: async () => {},
  }),
} satisfies ArtifactAdapter;

function device() {
  return createAgentDevice({
    backend: { platform: 'ios' },
    artifacts,
    policy: localCommandPolicy(),
  });
}

beforeEach(() => {
  reserved = [];
  mockOverlay.mockReset();
  mockOverlay.mockImplementation(async (input) => ({
    path: input.outputPath,
    videoPath: input.videoPath,
    telemetryPath: '/tmp/recording.gesture-telemetry.json',
    gestureEventCount: 2,
  }));
});

test('record overlay defaults to the video beside the recording and passes its options', async () => {
  const result = await device().recording.overlay({
    host: createLiveTestHostEnvironment(),
    video: { kind: 'path', path: '/tmp/recording.mp4' },
    fps: 15,
  });

  const input = mockOverlay.mock.calls[0]![0];
  assert.equal(input.videoPath, '/tmp/recording.mp4');
  assert.equal(input.outputPath, '/tmp/recording.touches.mp4');
  assert.equal(input.fps, 15);
  assert.equal(result.path, '/tmp/recording.touches.mp4');
  assert.equal(result.gestureEventCount, 2);
  assert.equal(reserved[0]?.published, true);
});

test('record overlay cleans a failed output, except when it is the recording itself', async () => {
  mockOverlay.mockRejectedValue(new Error('export failed'));
  const video = { kind: 'path', path: '/tmp/recording.mp4' } as const;

  await assert.rejects(() =>
    device().recording.overlay({ host: createLiveTestHostEnvironment(), video }),
  );
  await assert.rejects(() =>
    device().recording.overlay({ host: createLiveTestHostEnvironment(), video, out: video }),
  );

  assert.deepEqual(
    reserved.map(({ path, cleaned }) => ({ path, cleaned })),
    [
      { path: '/tmp/recording.touches.mp4', cleaned: true },
      { path: '/tmp/recording.mp4', cleaned: false },
    ],
  );
});

test('record overlay refuses a recording that is not a path', async () => {
  await assert.rejects(
    () =>
      device().recording.overlay({
        host: createLiveTestHostEnvironment(),
        video: { kind: 'uploadedArtifact', id: 'rec-1' },
      }),
    /needs the recording as a path/,
  );
  assert.equal(mockOverlay.mock.calls.length, 0);
});
