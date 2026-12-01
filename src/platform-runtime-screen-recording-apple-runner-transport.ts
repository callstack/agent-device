import path from 'node:path';
import type { ManagedProcessOwnership } from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import { isProcessAlive } from '@agent-device/host-kit/process';

/** Where a physical iOS runner writes recordings, relative to its app data container. */
const RUNNER_RECORDING_DIRECTORY = 'tmp/';

type AppleRunnerScreenRecordingStartRequest = Readonly<{
  device: DeviceInfo;
  appBundleId: string;
  outputPath: string;
  fps?: number;
  signal?: AbortSignal;
}>;

type AppleRunnerScreenRecordingStartResult = Readonly<{
  runnerSessionId: string;
  remotePath?: string;
  /** The app container the runner writes its recordings in, when the runner reports it. */
  runnerContainer?: string;
  recorderStartUptimeMs?: number;
}>;

export type AppleRunnerScreenRecordingTransport = Readonly<{
  authority: 'local-lease' | 'scoped-provider';
  available: boolean;
  start(
    request: AppleRunnerScreenRecordingStartRequest,
  ): Promise<AppleRunnerScreenRecordingStartResult>;
  inspect(device: DeviceInfo, runnerSessionId: string): Promise<ManagedProcessOwnership>;
  stop(
    request: Readonly<{
      device: DeviceInfo;
      runnerSessionId: string;
      appBundleId?: string;
      signal?: AbortSignal;
    }>,
  ): Promise<void>;
  /**
   * Removes the runner's recording file at exactly `remotePath` (`tmp/<recording file>` in the
   * runner's app container) and answers what the runner found. A runner in another container than
   * `runnerContainer` removes nothing and answers `other-container`. A provider transport without
   * this operation cannot remove recording files.
   */
  retire?(
    request: Readonly<{
      device: DeviceInfo;
      remotePath: string;
      runnerContainer: string;
      signal?: AbortSignal;
    }>,
  ): Promise<'removed' | 'absent' | 'other-container' | 'runner-update-required'>;
}>;

const localTransport: AppleRunnerScreenRecordingTransport = Object.freeze({
  authority: 'local-lease',
  available: true,
  start: startLocalAppleRunnerRecording,
  inspect: async (device, runnerSessionId) => await inspectLocalRunner(device, runnerSessionId),
  stop: async ({ device, runnerSessionId, appBundleId, signal }) => {
    const { runAppleRunnerCommand } =
      await import('@agent-device/platform-apple/runner/operations');
    await runAppleRunnerCommand(
      device,
      { command: 'recordStop', appBundleId },
      { signal, expectedRunnerSessionId: runnerSessionId },
    );
  },
  retire: retireLocalRunnerRecording,
});

async function retireLocalRunnerRecording({
  device,
  remotePath,
  runnerContainer,
  signal,
}: Parameters<NonNullable<AppleRunnerScreenRecordingTransport['retire']>>[0]) {
  const { runAppleRunnerCommand } = await import('@agent-device/platform-apple/runner/operations');
  let result: Record<string, unknown>;
  try {
    // Any runner session may answer: the runner removes only the exact recording file it is named,
    // and refuses every other name.
    result = await runAppleRunnerCommand(
      device,
      {
        command: 'recordDiscard',
        outPath: remotePath.slice(RUNNER_RECORDING_DIRECTORY.length),
        runnerContainer,
      },
      { signal },
    );
  } catch (error) {
    // The runner answers INVALID_ARGS only for a request it cannot decode, and this request is valid,
    // so the runner build predates the command.
    if (runnerErrorCode(error) === 'INVALID_ARGS') {
      return 'runner-update-required' as const;
    }
    throw error;
  }
  const { recordingFile } = result;
  if (
    recordingFile === 'removed' ||
    recordingFile === 'absent' ||
    recordingFile === 'other-container'
  )
    return recordingFile;
  throw new Error('Apple runner answered recording removal without the file state');
}

async function startLocalAppleRunnerRecording({
  device,
  appBundleId,
  outputPath,
  fps,
  signal,
}: AppleRunnerScreenRecordingStartRequest): Promise<AppleRunnerScreenRecordingStartResult> {
  const { readRunnerSessionLiveness, runAppleRunnerCommand } =
    await import('@agent-device/platform-apple/runner/operations');
  const recordingFileName = `agent-device-recording-${Date.now()}.mp4`;
  const remotePath =
    device.appleOs === 'macos' || device.kind !== 'device'
      ? undefined
      : `${RUNNER_RECORDING_DIRECTORY}${recordingFileName}`;
  const result = await runAppleRunnerCommand(
    device,
    {
      command: 'recordStart',
      outPath: runnerOutputPath(device, outputPath, recordingFileName, remotePath),
      ...(fps === undefined ? {} : { fps }),
      appBundleId,
    },
    { signal },
  );
  const session = readRunnerSessionLiveness(device.id);
  if (!session || session.liveness !== 'ready') {
    throw new Error('Apple runner recording did not expose a durable runner session identity');
  }
  try {
    signal?.throwIfAborted();
  } catch (error) {
    await runAppleRunnerCommand(
      device,
      { command: 'recordStop', appBundleId },
      { expectedRunnerSessionId: session.sessionId },
    ).catch(() => {});
    throw error;
  }
  return freezeRunnerStartResult(session.sessionId, remotePath, result);
}

function runnerOutputPath(
  device: DeviceInfo,
  outputPath: string,
  recordingFileName: string,
  remotePath: string | undefined,
): string {
  if (device.appleOs === 'macos') return outputPath;
  return remotePath === undefined ? path.basename(outputPath) : recordingFileName;
}

function freezeRunnerStartResult(
  runnerSessionId: string,
  remotePath: string | undefined,
  answer: Readonly<{ recorderStartUptimeMs?: unknown; runnerContainer?: unknown }>,
): AppleRunnerScreenRecordingStartResult {
  return Object.freeze({
    runnerSessionId,
    ...(remotePath === undefined ? {} : { remotePath }),
    ...(remotePath !== undefined && typeof answer.runnerContainer === 'string'
      ? { runnerContainer: answer.runnerContainer }
      : {}),
    ...(typeof answer.recorderStartUptimeMs === 'number'
      ? { recorderStartUptimeMs: answer.recorderStartUptimeMs }
      : {}),
  });
}

const unavailableScopedTransport: AppleRunnerScreenRecordingTransport = Object.freeze({
  authority: 'scoped-provider',
  available: false,
  start: async () => {
    throw new Error('Scoped Apple runner provider does not expose durable recording authority');
  },
  inspect: async () => 'ownership-lost' as const,
  stop: async () => {
    throw new Error('Scoped Apple runner recording authority is unavailable');
  },
  retire: async () => {
    throw new Error('Scoped Apple runner recording authority is unavailable');
  },
});

const transportScope = createScopedProvider(localTransport);

export function resolveAppleRunnerScreenRecordingTransport(): AppleRunnerScreenRecordingTransport {
  return transportScope.resolve();
}

export async function withAppleRunnerScreenRecordingTransport<T>(
  transport: AppleRunnerScreenRecordingTransport | undefined,
  task: () => Promise<T>,
): Promise<T> {
  return await transportScope.run(transport ?? unavailableScopedTransport, task);
}

async function inspectLocalRunner(
  device: DeviceInfo,
  runnerSessionId: string,
): Promise<ManagedProcessOwnership> {
  const { readRunnerSessionLiveness, readStaleRunnerLease, verifyLeaseRunnerPidIdentity } =
    await import('@agent-device/platform-apple/runner/operations');
  const active = readRunnerSessionLiveness(device.id);
  if (active) {
    if (active.liveness === 'gone') return 'missing';
    return active.sessionId === runnerSessionId ? 'owned-alive' : 'ownership-lost';
  }
  const lease = await readStaleRunnerLease(device.id);
  if (!lease) return 'missing';
  if (lease.sessionId !== runnerSessionId) return 'ownership-lost';
  if (lease.runnerPid === null || !isProcessAlive(lease.runnerPid)) return 'missing';
  return (await verifyLeaseRunnerPidIdentity(lease, lease.runnerPid))
    ? 'owned-alive'
    : 'ownership-lost';
}

/** The runner's own wire code on a failed exchange, read from the error's typed details. */
function runnerErrorCode(error: unknown): unknown {
  if (!(error instanceof Error) || !('details' in error)) return undefined;
  const { details } = error;
  return typeof details === 'object' && details !== null && 'runnerErrorCode' in details
    ? details.runnerErrorCode
    : undefined;
}
