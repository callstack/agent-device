import { AppError } from '@agent-device/kernel/errors';
import { SCREEN_RECORDING_OUTPUT_REASONS } from '@agent-device/contracts/screen-recording-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';

import { recordingFileStore } from '@agent-device/capture-kit/recording-artifact-fixtures';

export const androidRecordingDevice = {
  platform: 'android' as const,
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator' as const,
  target: 'mobile' as const,
  booted: true,
};

export function recordingInput() {
  return {
    sessionId: 'one',
    outputPath: '/tmp/capture.mp4',
    scope: 'device' as const,
    showTouches: true,
    hideTouchesRequested: false,
    recordOnlySession: false,
    fence: { token: 'fence-1', generation: 2 },
  };
}

export function recordingHost(overrides: Record<string, unknown>): PlatformRuntimeHost {
  const stopped = new Set<string>();
  const store =
    (overrides as { files?: ReturnType<typeof recordingFileStore> }).files ?? recordingFileStore();
  // The device's own files, so `exists` answers what a disposal did or failed to do rather than
  // always agreeing that an artifact is still there.
  const deviceFiles = new Set<string>();
  const legacy = overrides as Record<string, any>;
  const transport = {
    ...overrides,
    mode: legacy.mode ?? ('local' as const),
    start: async (input: { remotePath: string; quality: 'medium' | 'high'; size?: 'reduced' }) => {
      const { remotePath } = input;
      const started = await (legacy.start?.(input) ?? recordingProcess('42', remotePath));
      deviceFiles.add(remotePath);
      return 'process' in started
        ? { process: { ...started.process, remotePath } }
        : recordingProcess(started.remotePid, remotePath);
    },
    exists: async (remotePath: string) =>
      legacy.exists ? await legacy.exists(remotePath) : deviceFiles.has(remotePath),
    size: async (remotePath: string) => (legacy.size ? await legacy.size(remotePath) : 1),
    inspect: async (processIdentity: { pid: string }) =>
      legacy.inspect
        ? await legacy.inspect(processIdentity)
        : legacy.isRunning
          ? (await legacy.isRunning(processIdentity.pid))
            ? 'owned-alive'
            : 'missing'
          : stopped.has(processIdentity.pid)
            ? 'missing'
            : 'owned-alive',
    // The capture is the real host's reading of the device's file. A test that wants a refusal
    // answers here with the AppError the host would have built; the neutral default says the
    // capture held nothing.
    readStartupFailure: async () => await legacy.readStartupFailure?.(),
    discardStartupCapture: async () => {
      await legacy.discardStartupCapture?.();
    },
    stop: async (processIdentity: { pid: string }, options?: { force?: boolean }) => {
      if (legacy.stop) return await legacy.stop(processIdentity, options);
      if (legacy.signal) {
        const ok = await legacy.signal({ pid: processIdentity.pid, force: options?.force });
        return ok ? ('stopped' as const) : ('uncertain' as const);
      }
      if (stopped.has(processIdentity.pid)) return 'already-missing' as const;
      stopped.add(processIdentity.pid);
      return 'stopped' as const;
    },
    pullPlayable: async (input: { remotePath: string; outputPath: string }) => {
      const pulled = legacy.pullPlayable
        ? await legacy.pullPlayable(input)
        : legacy.pull
          ? { ...(await legacy.pull(input)), playable: true }
          : { stdout: '', stderr: '', exitCode: 0, playable: true };
      // A pull that succeeded left a file on the host, and the stop copies from that file. Modelling
      // it here is what makes a stop that pulls from nowhere fail instead of quietly succeeding.
      if (pulled.exitCode === 0) store.files.set(input.outputPath, 'pulled');
      return pulled;
    },
    remove: async (remotePath: string) => {
      const removed = legacy.remove ? await legacy.remove(remotePath) : true;
      if (removed) deviceFiles.delete(remotePath);
      return removed;
    },
    manifestPathFor: (remotePath: string) =>
      legacy.manifestPathFor?.(remotePath) ??
      `${remotePath.slice(0, remotePath.lastIndexOf('/'))}/agent-device-recording-active.json`,
    readManifest: async (manifestPath: string, signal?: AbortSignal) =>
      legacy.readManifest
        ? await legacy.readManifest(manifestPath, signal)
        : { status: 'missing' as const },
    writeManifest: async (
      request: { manifestPath: string; contents: string },
      signal?: AbortSignal,
    ) => {
      await legacy.writeManifest?.(request, signal);
    },
    removeManifest: async (manifestPath: string) =>
      legacy.removeManifest ? await legacy.removeManifest(manifestPath) : true,
    // A device a test does not reboot names no boot, which is what proves nothing.
    observeBootTimeMs: async (signal?: AbortSignal) =>
      legacy.observeBootTimeMs
        ? await legacy.observeBootTimeMs(signal)
        : { observed: false as const, reason: 'unobserved' as const },
    probeRunningWriters: async (remotePath: string) => {
      const found = await (legacy.findRunning?.(remotePath) ?? ['42', '43', '66']);
      if (!Array.isArray(found)) return found;
      return {
        writers: found.map(
          (entry: string | { pid: string; remotePath: string; startTime: string }) =>
            typeof entry === 'string' ? { pid: entry, remotePath, startTime: '1' } : entry,
        ),
        conclusive: true,
      };
    },
  };
  return {
    screenRecording: {
      android: { resolve: async () => transport },
      outputs: Object.assign({}, store.outputs, legacy.outputs),
      finalize: Object.assign(
        { sniff: async () => {}, complete: async () => ({}) },
        legacy.finalize,
      ),
    },
  } as unknown as PlatformRuntimeHost;
}

export function recordingProcess(
  remotePid: string,
  remotePath = '/sdcard/agent-device-recording-1.mp4',
) {
  return {
    process: { pid: remotePid, remotePath, startTime: '1' },
  };
}

/**
 * The refusal the host's container check gives a pulled copy that is no video at all (no `ftyp` or
 * `moov`), with the typed reason the Android stop reads.
 */
export function noVideoContainerRefusal(outputPath: string): AppError {
  return new AppError('COMMAND_FAILED', `recording is not a video: ${outputPath}`, {
    reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason,
  });
}
