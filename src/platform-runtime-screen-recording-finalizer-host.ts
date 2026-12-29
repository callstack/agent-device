import { AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { SCREEN_RECORDING_OUTPUT_REASONS } from '@agent-device/contracts/screen-recording-runtime';
import type { ScreenRecordingRuntimeHost } from '@agent-device/contracts/screen-recording-runtime-host';
import type { Deadline } from '@agent-device/host-kit/retry';
import {
  getRecordingOverlaySupportWarning,
  overlayRecordingTouches,
  startRecordingOverlayBudget,
} from '@agent-device/capture-kit/recording-overlay';
import { persistRecordingTelemetry } from '@agent-device/capture-kit/recording-telemetry';
import {
  hasVideoContainer,
  isPlayableVideo,
  waitForPlayableVideo,
  waitForStableFile,
} from '@agent-device/capture-kit/recording-video';

export function createScreenRecordingFinalizer(
  host: HostEnvironment,
): ScreenRecordingRuntimeHost['finalize'] {
  return Object.freeze({
    sniff: async (input) => await sniffRecording(input),
    complete: async (input) => await finalizeScreenRecording(host, input),
  });
}

async function sniffRecording(input: Readonly<{ outputPath: string }>): Promise<void> {
  if (!(await hasVideoContainer(input.outputPath))) throw unplayableRecording(input.outputPath);
}

async function finalizeScreenRecording(
  host: HostEnvironment,
  input: Parameters<ScreenRecordingRuntimeHost['finalize']['complete']>[0],
) {
  const finalizeDeadline = startRecordingOverlayBudget();
  if (input.completedWrite !== 'copy' && input.completedWrite !== 'download') {
    await waitForStableFile(input.outputPath);
  }
  if (!(await waitForPlayableVideo(input.outputPath, { host, deadline: finalizeDeadline }))) {
    throw unplayableRecording(input.outputPath);
  }
  const telemetryPath = persistRecordingTelemetry({
    recording: {
      outPath: input.outputPath,
      ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
      gestureEvents: [...input.gestureEvents],
    },
  });
  if (!input.showTouches || input.gestureEvents.length === 0) return { telemetryPath };
  return await overlayTouches(host, input, telemetryPath, finalizeDeadline);
}

async function overlayTouches(
  host: HostEnvironment,
  input: Parameters<ScreenRecordingRuntimeHost['finalize']['complete']>[0],
  telemetryPath: string,
  deadline: Deadline,
) {
  const warning = getRecordingOverlaySupportWarning();
  if (warning) return { telemetryPath, overlayWarning: warning };
  try {
    await overlayRecordingTouches({
      host,
      videoPath: input.outputPath,
      telemetryPath,
      exportQuality: input.exportQuality,
      ...(input.fps === undefined ? {} : { fps: input.fps }),
      targetLabel: input.targetLabel,
      deadline,
    });
    if (!(await isPlayableVideo(input.outputPath, host))) {
      throw new Error('recording post-processing produced an unplayable video');
    }
    return { telemetryPath };
  } catch (error) {
    return {
      telemetryPath,
      overlayWarning: `failed to overlay recording touches: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function unplayableRecording(outputPath: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `recording was not finalized into a playable video: ${outputPath}`,
    {
      reason: SCREEN_RECORDING_OUTPUT_REASONS.unplayable.reason,
      retriable: true,
      hint:
        'Run record stop again: a recorder that is still finalizing its file is playable on the ' +
        'next stop, and the recording keeps its evidence either way. If the recorder died before ' +
        'writing a video, close this session to release the device and record again.',
    },
  );
}
