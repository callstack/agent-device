import path from 'node:path';
import {
  overlaySavedRecording,
  recordingOverlayPath,
  type RecordingOverlayResult,
} from '@agent-device/capture-kit/recording-overlay';
import { AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type {
  ArtifactDescriptor,
  FileInputRef,
  FileOutputRef,
  ReservedOutputFile,
} from '@agent-device/contracts/artifact-adapter';
import type { CommandContext } from '@agent-device/contracts/runtime-contract';
import type { RuntimeCommand } from '../../runtime-types.ts';
import { reserveCommandOutput, resolveCommandInput } from '../../io-policy.ts';

export type RecordingOverlayCommandOptions = CommandContext & {
  /** The caller's host; the overlay export compiles and spawns through it. */
  host: HostEnvironment;
  /**
   * The exported recording to draw into. A path, because the gesture telemetry is read from the
   * file `record stop` wrote beside it.
   */
  video: FileInputRef;
  /** Defaults to `<name>.touches.<ext>` beside the recording. Naming the recording replaces it. */
  out?: FileOutputRef;
  fps?: number;
};

export type RecordingOverlayCommandResult = RecordingOverlayResult & {
  artifact?: ArtifactDescriptor;
};

/**
 * Draws the touch overlay into an already exported recording.
 *
 * `record stop` draws it inside the stop. A caller that decides after the stop which recordings it
 * keeps stops with `--hide-touches` and draws the kept ones here. Like the contact sheet, this is
 * work over a file: it needs no session, no device, and no daemon.
 */
export const overlayCommand: RuntimeCommand<
  RecordingOverlayCommandOptions,
  RecordingOverlayCommandResult
> = async (runtime, options): Promise<RecordingOverlayCommandResult> => {
  if (!options.video) {
    throw new AppError('INVALID_ARGS', 'record overlay requires a recording to draw into');
  }
  if (options.video.kind !== 'path') {
    throw new AppError(
      'INVALID_ARGS',
      'record overlay needs the recording as a path: its gesture telemetry is read from beside it',
    );
  }

  const video = await resolveCommandInput(runtime, options.video, {
    usage: 'record overlay',
    field: 'video',
  });
  let output: ReservedOutputFile | undefined;

  try {
    output = await reserveCommandOutput(
      runtime,
      options.out ?? { kind: 'path', path: recordingOverlayPath(video.path) },
      { field: 'path', ext: path.extname(video.path) || '.mp4', artifactType: 'screen-recording' },
    );
    const overlay = await overlaySavedRecording({
      host: options.host,
      videoPath: video.path,
      outputPath: output.path,
      ...(options.fps === undefined ? {} : { fps: options.fps }),
    });
    const artifact = await output.publish();
    return {
      ...overlay,
      path: publishedOverlayPath(overlay.path, artifact),
      ...(artifact ? { artifact } : {}),
    };
  } catch (error) {
    // A failed export leaves the recording as it was, so a reservation on the recording itself
    // must not be cleaned away with it.
    if (output && path.resolve(output.path) !== path.resolve(video.path)) await output.cleanup?.();
    throw error;
  } finally {
    await video.cleanup?.();
  }
};

function publishedOverlayPath(
  overlayPath: string,
  artifact: ArtifactDescriptor | undefined,
): string {
  if (!artifact) return overlayPath;
  return artifact.kind === 'localPath' ? artifact.path : (artifact.clientPath ?? overlayPath);
}
