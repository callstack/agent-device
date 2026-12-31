import { randomUUID } from 'node:crypto';
import type { AddMediaInput, AddMediaResult } from '@agent-device/contracts/app-deployment-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv, type ShellWord } from '@agent-device/kernel/device-shell';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';

/** Android 11 to 13 scan this path but not its `/sdcard` link. */
const PICTURES_DIRECTORY = '/storage/emulated/0/Pictures';
/** The shell can write only to the gallery of this user. */
const MAIN_USER = 0;
/** `scan_file` takes a path from the shell since Android 11. */
const SCAN_FILE_MIN_SDK = 30;
const MAX_NAME_LENGTH = 100;
const ADB_PUSH_TIMEOUT_MS = 60_000;
const ADB_SHELL_TIMEOUT_MS = 15_000;

const MEDIA_REASONS = {
  // The gallery scan that `media add` uses needs Android 11 or newer, so nothing was sent.
  androidVersionUnsupported: { reason: 'media-android-version-unsupported' },
  // A second Android user is in the foreground. adb reaches only the gallery of the main user, so nothing was sent.
  secondaryUser: { reason: 'media-android-secondary-user' },
  // Android read no width and height from the photo. The pushed file is removed again, or named in `leftOnDevice`.
  photoNotReadable: { reason: 'media-photo-not-readable' },
} as const satisfies ReasonTable<'media'>;

/**
 * Adds one photo to the gallery and confirms it there. A photo that does not arrive is removed
 * again: a pushed file without a size stays in the gallery as an empty tile.
 */
export async function addAndroidPhoto(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  photo: AddMediaInput,
  signal: AbortSignal,
): Promise<AddMediaResult> {
  const shell = async (words: ShellWord[], shellSignal?: AbortSignal) =>
    await host.androidTools.runAdb(
      device,
      deviceShellArgv('adb', 'shell', words),
      { allowFailure: true, timeoutMs: ADB_SHELL_TIMEOUT_MS },
      shellSignal,
    );
  const readNumber = async (words: ShellWord[], failure: string) => {
    const answer = requireExecSuccess(await shell(words, signal), failure).stdout.trim();
    if (!/^\d+$/.test(answer)) throw new AppError('COMMAND_FAILED', failure, { stdout: answer });
    return Number(answer);
  };
  requireScanFileSupport(
    await readNumber(['getprop', 'ro.build.version.sdk'], 'Reading the Android version failed'),
  );
  requireMainUser(await readNumber(['am', 'get-current-user'], 'Reading the Android user failed'));

  const fileName = uniqueFileName(photo);
  const devicePath = `${PICTURES_DIRECTORY}/${fileName}`;
  try {
    requireExecSuccess(
      await host.androidTools.runAdb(
        device,
        ['push', photo.path, devicePath],
        { allowFailure: true, timeoutMs: ADB_PUSH_TIMEOUT_MS },
        signal,
      ),
      'Copying the photo to the device failed',
    );
    requireExecSuccess(
      await shell(
        [
          'content',
          'call',
          '--uri',
          'content://media',
          '--method',
          'scan_file',
          '--arg',
          devicePath,
        ],
        signal,
      ),
      'Scanning the photo into the gallery failed',
    );
    const row = requireExecSuccess(
      await shell(
        [
          'content',
          'query',
          '--uri',
          'content://media/external/images/media',
          '--projection',
          'width:height',
          '--where',
          `_display_name='${fileName}'`,
        ],
        signal,
      ),
      'Reading the photo from the gallery failed',
    );
    if (!/\bwidth=[1-9]\d*, height=[1-9]/.test(row.stdout)) {
      throw new AppError('COMMAND_FAILED', 'Android could not read the photo', {
        reason: MEDIA_REASONS.photoNotReadable.reason,
        hint: 'Check that the photo opens on this computer and is not cut off, then retry.',
      });
    }
  } catch (error) {
    const removed = await shell(['rm', '-f', devicePath]).then(
      ({ exitCode }) => exitCode === 0,
      () => false,
    );
    if (removed) throw error;
    const failure = asAppError(error);
    failure.details = { ...failure.details, leftOnDevice: devicePath };
    throw failure;
  }
  return { fileName };
}

function requireScanFileSupport(sdk: number): void {
  if (sdk >= SCAN_FILE_MIN_SDK) return;
  throw new AppError('UNSUPPORTED_OPERATION', 'media add requires Android 11 or newer', {
    reason: MEDIA_REASONS.androidVersionUnsupported.reason,
    sdk,
    dispatched: 'no',
  });
}

function requireMainUser(user: number): void {
  if (user === MAIN_USER) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'media add works only for the main Android user, and another user is in the foreground',
    {
      reason: MEDIA_REASONS.secondaryUser.reason,
      hint: 'Switch to the main user with adb shell am switch-user 0, then retry.',
      dispatched: 'no',
    },
  );
}

function uniqueFileName({ name, extension }: AddMediaInput): string {
  const plainName = name
    .replaceAll(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, MAX_NAME_LENGTH);
  return `${plainName || 'photo'}-${randomUUID().slice(0, 8)}.${extension}`;
}
