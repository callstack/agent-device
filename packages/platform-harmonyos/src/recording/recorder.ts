import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { execFailureDetails, requireExecSuccess } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import type { ShellWord } from '@agent-device/kernel/device-shell';
import type { HarmonyHdcRunner } from '../hdc.ts';

/**
 * The device-side HarmonyOS screen recorder, driven entirely through HDC. It is the family's own
 * transport: the shared screen-recording host keeps output preparation and video finalization, and
 * nothing else needs to know the recorder's ability ids or media-tool commands.
 */
export type HarmonyScreenRecorder = Readonly<{
  start(device: DeviceInfo, fileName: string): Promise<HostCommandResult>;
  stop(device: DeviceInfo, signal?: AbortSignal): Promise<HostCommandResult>;
  findMedia(
    device: DeviceInfo,
    fileName: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  stageMedia(
    device: DeviceInfo,
    input: Readonly<{ mediaUri: string; remotePath: string }>,
    signal?: AbortSignal,
  ): Promise<boolean>;
  stagedFileSize(
    device: DeviceInfo,
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<number | undefined>;
  pull(
    device: DeviceInfo,
    input: Readonly<{ remotePath: string; outputPath: string }>,
    signal?: AbortSignal,
  ): Promise<HostCommandResult>;
  exportSha256(outputPath: string): Promise<string>;
  remove(device: DeviceInfo, remotePath: string, signal?: AbortSignal): Promise<boolean>;
  removeMedia(device: DeviceInfo, mediaUri: string, signal?: AbortSignal): Promise<boolean>;
}>;

const SCREEN_RECORDER_ABILITY = 'com.huawei.hmos.screenrecorder';
const SCREEN_RECORDER_SERVICE_ABILITY = 'com.huawei.hmos.screenrecorder.ServiceExtAbility';

/** Binds the recorder to the plugin's HDC route, so every HDC call runs on the host. */
export function createHarmonyScreenRecorder(hdc: HarmonyHdcRunner): HarmonyScreenRecorder {
  const requireTransport = async (
    device: DeviceInfo,
    command: Promise<HostCommandResult>,
    signal?: AbortSignal,
  ): Promise<HostCommandResult> => {
    const result = await command;
    if (!/^\[Fail\]/m.test(result.stdout) && !/^\[Fail\]/m.test(result.stderr)) return result;
    const probe = await hdc.runShell(device, ['echo', 'hdc-connected'], {
      allowFailure: true,
      signal,
    });
    const connected = probe.exitCode === 0 && probe.stdout.trim() === 'hdc-connected';
    throw new AppError(
      'COMMAND_FAILED',
      'HDC reported a failure',
      execFailureDetails(
        result,
        connected ? undefined : { reason: DURABLE_RESOURCE_REASONS.transportFailed.reason },
      ),
    );
  };
  const hdcShell = (device: DeviceInfo, words: readonly ShellWord[], signal?: AbortSignal) =>
    requireTransport(device, hdc.runShell(device, words, { allowFailure: true, signal }), signal);
  return Object.freeze({
    start: async (device, fileName) =>
      await hdcShell(
        device,
        [
          'aa',
          'start',
          '-b',
          SCREEN_RECORDER_ABILITY,
          '-a',
          SCREEN_RECORDER_SERVICE_ABILITY,
          '--ps',
          'CustomizedFileName',
          fileName,
        ],
      ),
    stop: async (device, signal) =>
      await hdcShell(
        device,
        ['aa', 'start', '-b', SCREEN_RECORDER_ABILITY, '-a', SCREEN_RECORDER_SERVICE_ABILITY],
        signal,
      ),
    findMedia: async (device, fileName, signal) => {
      const result = await hdcShell(device, ['mediatool', 'query', fileName, '-u'], signal);
      requireExecSuccess(result, 'Failed to query HarmonyOS recording media');
      const uri = /^find 1 result\s+uri\s+"(file:\/\/[^\s"']+)"$/.exec(result.stdout.trim())?.[1];
      if (uri?.endsWith(`/${fileName}`) && !result.stderr.trim()) return uri;
      if (result.stdout.trim() === 'find 0 result' && !result.stderr.trim()) return undefined;
      throw new AppError('COMMAND_FAILED', 'Unrecognized HarmonyOS recording media query result', {
        reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    },
    stageMedia: async (device, input, signal) =>
      (await hdcShell(device, ['mediatool', 'recv', input.mediaUri, input.remotePath], signal))
        .exitCode === 0,
    stagedFileSize: async (device, remotePath, signal) => {
      const result = await hdcShell(device, ['stat', '-c', '%s', remotePath], signal);
      if (result.exitCode !== 0) return undefined;
      const size = Number(result.stdout.trim());
      return Number.isSafeInteger(size) && size > 0 ? size : undefined;
    },
    pull: async (device, input, signal) =>
      await requireTransport(
        device,
        hdc.run(device, ['file', 'recv', input.remotePath, input.outputPath], {
          allowFailure: true,
          signal,
        }),
        signal,
      ),
    exportSha256: async (outputPath) => {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(outputPath)) hash.update(chunk);
      return hash.digest('hex');
    },
    remove: async (device, remotePath, signal) =>
      (await hdcShell(device, ['rm', '-f', remotePath], signal)).exitCode === 0,
    removeMedia: async (device, mediaUri, signal) =>
      (await hdcShell(device, ['mediatool', 'delete', mediaUri], signal)).exitCode === 0,
  });
}
