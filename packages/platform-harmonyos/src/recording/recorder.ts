import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import { shellQuote, type ShellWord } from '@agent-device/kernel/device-shell';
import type { HarmonyHdcRunner } from '../hdc.ts';

/**
 * The device-side HarmonyOS screen recorder, driven entirely through HDC. It is the family's own
 * transport: the shared screen-recording host keeps output preparation and video finalization, and
 * nothing else needs to know the recorder's ability ids or media-tool commands.
 */
export type HarmonyScreenRecorder = Readonly<{
  start(device: DeviceInfo, fileName: string, signal?: AbortSignal): Promise<HostCommandResult>;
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
  remove(device: DeviceInfo, remotePath: string, signal?: AbortSignal): Promise<boolean>;
  removeMedia(device: DeviceInfo, mediaUri: string, signal?: AbortSignal): Promise<boolean>;
  /** Whether the device itself reports the staged file at exactly `remotePath`. */
  stagedPresence(
    device: DeviceInfo,
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<HarmonyArtifactPresence>;
  /** Whether the device's media library itself reports an item for exactly `fileName`. */
  mediaPresence(
    device: DeviceInfo,
    fileName: string,
    signal?: AbortSignal,
  ): Promise<HarmonyArtifactPresence>;
}>;

/**
 * What the device reported about one recording artifact. `unavailable`: no answer the device printed
 * itself, so nothing is proven either way. An HDC exit status alone is never an answer.
 */
export type HarmonyArtifactPresence = 'present' | 'absent' | 'unavailable';

const LIST_EXIT = 'agent-device-list-exit=';
const MEDIA_QUERY_EXIT = 'agent-device-media-query-exit=';

const SCREEN_RECORDER_ABILITY = 'com.huawei.hmos.screenrecorder';
const SCREEN_RECORDER_SERVICE_ABILITY = 'com.huawei.hmos.screenrecorder.ServiceExtAbility';

/** Binds the recorder to the plugin's HDC route, so every HDC call runs on the host. */
export function createHarmonyScreenRecorder(hdc: HarmonyHdcRunner): HarmonyScreenRecorder {
  const hdcShell = async (
    device: DeviceInfo,
    words: readonly ShellWord[],
    signal?: AbortSignal,
  ): Promise<HostCommandResult> =>
    await hdc.runShell(device, words, { allowFailure: true, signal });
  const hdcCommand = async (
    device: DeviceInfo,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<HostCommandResult> => await hdc.run(device, args, { allowFailure: true, signal });
  return Object.freeze({
    start: async (device, fileName, signal) =>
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
        signal,
      ),
    stop: async (device, signal) =>
      await hdcShell(
        device,
        ['aa', 'start', '-b', SCREEN_RECORDER_ABILITY, '-a', SCREEN_RECORDER_SERVICE_ABILITY],
        signal,
      ),
    findMedia: async (device, fileName, signal) =>
      (await hdcShell(device, ['mediatool', 'query', fileName, '-u'], signal)).stdout.match(
        /file:\/\/[^\s"']+/,
      )?.[0],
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
      await hdcCommand(device, ['file', 'recv', input.remotePath, input.outputPath], signal),
    remove: async (device, remotePath, signal) =>
      (await hdcShell(device, ['rm', '-f', remotePath], signal)).exitCode === 0,
    removeMedia: async (device, mediaUri, signal) =>
      (await hdcShell(device, ['mediatool', 'delete', mediaUri], signal)).exitCode === 0,
    // A failed existence test reads like a missing file, so absence is a successful listing of the
    // staging directory, by the device's own exit status, that does not name the file.
    stagedPresence: async (device, remotePath, signal) => {
      const directory = path.posix.dirname(remotePath);
      const script = `ls -1a ${shellQuote(directory)}; echo ${LIST_EXIT}$?`;
      // Only the line framing is transport: a sibling whose name differs by spaces is not the file.
      const lines = (await hdcShell(device, ['sh', '-c', script], signal)).stdout.split(/\r?\n/);
      if (!lines.includes(`${LIST_EXIT}0`)) return 'unavailable';
      return lines.includes(path.posix.basename(remotePath)) ? 'present' : 'absent';
    },
    // The device prints the media tool's own count and, after it, the marker that the lookup ran to
    // its end, so silence or a failed lookup is never read as an empty answer. The tool exits 255 when
    // it finds nothing, so only its printed count proves absence, never its exit status.
    mediaPresence: async (device, fileName, signal) => {
      const script = `mediatool query ${shellQuote(fileName)} -u; echo ${MEDIA_QUERY_EXIT}$?`;
      const { stdout } = await hdcShell(device, ['sh', '-c', script], signal);
      const lines = stdout.split(/\r?\n/);
      if (!lines.some((line) => line.startsWith(MEDIA_QUERY_EXIT))) return 'unavailable';
      if (/file:\/\/[^\s"']+/.test(stdout)) return 'present';
      return lines.includes('find 0 result') ? 'absent' : 'unavailable';
    },
  });
}
