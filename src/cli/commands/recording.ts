import { AppError } from '@agent-device/kernel/errors';
import type { AgentDeviceRuntimeConfig } from '@agent-device/contracts/runtime-contract';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type {
  RecordingContactSheetCommandOptions,
  RecordingContactSheetCommandResult,
  RecordingOverlayCommandOptions,
  RecordingOverlayCommandResult,
} from '@agent-device/command-runtime';
import { resolveUserPath } from '@agent-device/host-kit/file';
import { writeCommandOutput } from './shared.ts';
import type { ClientCommandHandler, ClientCommandParams } from './router-types.ts';

/** The `record` actions that work on a finished file locally instead of asking a device for anything. */
const CONTACT_SHEET_ACTION = 'contact-sheet';
const OVERLAY_ACTION = 'overlay';

export const recordingCommand: ClientCommandHandler = async (params) => {
  if (params.positionals[0] === CONTACT_SHEET_ACTION) return await contactSheetAction(params);
  if (params.positionals[0] === OVERLAY_ACTION) return await overlayAction(params);
  return false;
};

function localRuntimeConfig(
  host: ClientCommandParams['host'],
  createLocalArtifactAdapter: typeof import('@agent-device/host-kit/local-artifact-adapter').createLocalArtifactAdapter,
): AgentDeviceRuntimeConfig {
  return {
    backend: { platform: 'ios' },
    artifacts: createLocalArtifactAdapter({ cwd: host.cwd }),
    sessions: {
      get: (name) => ({ name }),
      set: () => {},
    },
    policy: localCommandPolicy(),
  };
}

async function overlayAction({ positionals, flags, host }: ClientCommandParams): Promise<true> {
  if (positionals.length !== 2 || !positionals[1]) {
    throw new AppError(
      'INVALID_ARGS',
      'record overlay requires one recording path: record overlay <video.mp4> [--out <path>] [--fps <n>]',
    );
  }

  // The package has one entry, so importing it evaluates the capture, selector and interaction
  // bindings; the overlay wrapper then loads the full runtime on demand.
  const [{ executeRecordingOverlay }, { createLocalArtifactAdapter }] = await Promise.all([
    import('@agent-device/command-runtime'),
    import('@agent-device/host-kit/local-artifact-adapter'),
  ]);
  const options: RecordingOverlayCommandOptions = {
    host,
    video: { kind: 'path', path: resolveUserPath(positionals[1], { cwd: host.cwd }) },
    ...(typeof flags.out === 'string'
      ? { out: { kind: 'path', path: resolveUserPath(flags.out, { cwd: host.cwd }) } }
      : {}),
    ...(flags.fps === undefined ? {} : { fps: flags.fps }),
  };
  const result = await executeRecordingOverlay(
    localRuntimeConfig(host, createLocalArtifactAdapter),
    options,
  );

  await writeCommandOutput(flags, result, () => formatOverlaySummary(result));
  return true;
}

/** Leads with the path so a caller can capture it the way it captures `record stop`. */
function formatOverlaySummary(result: RecordingOverlayCommandResult): string {
  return [
    result.path,
    result.gestureEventCount === 0
      ? 'no gestures in the telemetry; the recording was copied unchanged'
      : `${result.gestureEventCount} ${result.gestureEventCount === 1 ? 'gesture' : 'gestures'} drawn`,
  ].join('\n');
}

async function contactSheetAction({
  positionals,
  flags,
  host,
}: ClientCommandParams): Promise<true> {
  if (positionals.length > 2) {
    throw new AppError(
      'INVALID_ARGS',
      'record contact-sheet accepts one recording path: record contact-sheet <video.mp4> [--out <sheet.png>]',
    );
  }

  const recordingPath = resolveUserPath(readRequiredPositional(positionals[1]), {
    cwd: host.cwd,
  });
  const outputPath =
    typeof flags.out === 'string' ? resolveUserPath(flags.out, { cwd: host.cwd }) : undefined;

  // The package has one entry, so importing it evaluates the capture, selector and interaction
  // bindings; the contact-sheet wrapper then loads the full runtime on demand.
  const [{ executeRecordingContactSheet }, { createLocalArtifactAdapter }] = await Promise.all([
    import('@agent-device/command-runtime'),
    import('@agent-device/host-kit/local-artifact-adapter'),
  ]);
  const config = localRuntimeConfig(host, createLocalArtifactAdapter);

  const options: RecordingContactSheetCommandOptions = {
    host,
    video: { kind: 'path', path: recordingPath },
    ...(outputPath ? { out: { kind: 'path', path: outputPath } } : {}),
  };
  const result = await executeRecordingContactSheet(config, options);

  await writeCommandOutput(flags, result, () => formatContactSheetSummary(result));
  return true;
}

function readRequiredPositional(value: string | undefined): string {
  if (value) return value;
  throw new AppError(
    'INVALID_ARGS',
    'record contact-sheet requires a recording path: record contact-sheet <video.mp4>',
  );
}

/**
 * Leads with the path so a caller can capture it the way it captures `record stop`, then says how
 * much of the recording the sheet actually covers — a full grid is not the same claim as a review.
 */
function formatContactSheetSummary(result: RecordingContactSheetCommandResult): string {
  const seconds = (result.durationMs / 1000).toFixed(result.durationMs % 1000 === 0 ? 0 : 1);
  const lines = [
    result.path,
    `${result.cells.length} cells over ${seconds}s ` +
      `(${result.sampledFrameCount} sample times, ${result.decodedFrameCount} frames decoded)`,
  ];
  return result.warning ? [...lines, result.warning].join('\n') : lines.join('\n');
}
