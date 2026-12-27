import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';
import type { ScreenRecordingRuntimeHost } from '@agent-device/contracts/screen-recording-runtime-host';
import type { ScreenRecordingStartInput } from '@agent-device/contracts/screen-recording-runtime';
import type { HarmonyScreenRecorder } from './recorder.ts';
import type { HarmonyScreenRecordingOperationHost } from './runtime.ts';

export const harmonyDevice = Object.freeze({
  platform: 'harmonyos' as const,
  id: 'harmony-device',
  name: 'Harmony',
  kind: 'device' as const,
  target: 'mobile' as const,
  booted: true,
});

export function harmonyRecordingInput(
  overrides: Partial<ScreenRecordingStartInput> = {},
): ScreenRecordingStartInput {
  return {
    sessionId: 'one',
    outputPath: '/tmp/harmony.mp4',
    scope: 'device',
    showTouches: true,
    hideTouchesRequested: false,
    recordOnlySession: false,
    fence: { token: 'fence', generation: 1 },
    ...overrides,
  };
}

export function harmonyCommandSuccess() {
  return { stdout: 'start ability successfully', stderr: '', exitCode: 0 };
}

export function harmonyRecordingHost(
  overrides: Partial<HarmonyScreenRecorder> & {
    complete?: ScreenRecordingRuntimeHost['finalize']['complete'];
    sniff?: ScreenRecordingRuntimeHost['finalize']['sniff'];
    sha256?: ScreenRecordingRuntimeHost['outputs']['sha256'];
    prepare?: ScreenRecordingRuntimeHost['outputs']['prepare'];
  } = {},
): HarmonyScreenRecordingOperationHost {
  const recorder: HarmonyScreenRecorder = {
    start: overrides.start ?? (async () => harmonyCommandSuccess()),
    stop: overrides.stop ?? (async () => harmonyCommandSuccess()),
    findMedia: overrides.findMedia ?? (async () => 'file://media/video'),
    stageMedia: overrides.stageMedia ?? (async () => true),
    stagedFileSize: overrides.stagedFileSize ?? (async () => 12),
    pull: overrides.pull ?? (async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    remove: overrides.remove ?? (async () => true),
    removeMedia: overrides.removeMedia ?? (async () => true),
  };
  return {
    recorder,
    screenRecording: {
      outputs: {
        ...recordingFileStore().outputs,
        sha256:
          overrides.sha256 ??
          (async (path) => createHash('sha256').update(fs.readFileSync(path)).digest('hex')),
        prepare: overrides.prepare ?? (async () => {}),
      },
      finalize: {
        sniff: overrides.sniff ?? (async () => {}),
        complete: overrides.complete ?? (async () => ({})),
      },
    },
    clock: { now: () => 0, sleep: async () => {} },
  };
}
