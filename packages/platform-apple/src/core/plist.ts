import { readHostBinaryFile } from '@agent-device/host-kit/host-file';
import {
  APPLE_PLIST_TIMEOUT_MS,
  readApplePlistJson,
  runAppleToolCommand,
} from './tool-provider.ts';

export async function readInfoPlistString(
  infoPlistPath: string,
  key: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const plist = await readApplePlistJson(infoPlistPath, signal);
    const value = plist?.[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  } catch {
    signal?.throwIfAborted();
    // Fall through to portable parsing for non-Darwin environments without plist tooling.
  }

  try {
    const result = await runAppleToolCommand(
      'plutil',
      ['-extract', key, 'raw', '-o', '-', infoPlistPath],
      {
        allowFailure: true,
        timeoutMs: APPLE_PLIST_TIMEOUT_MS,
        signal,
      },
    );
    if (result.exitCode === 0) {
      const value = result.stdout.trim();
      if (value.length > 0) {
        return value;
      }
    }
  } catch {
    signal?.throwIfAborted();
    // Fall through to portable parsing for non-Darwin environments without plutil.
  }

  try {
    const { parseApplePlist } = await import('./plist-value.ts');
    const value = parseApplePlist(await readHostBinaryFile(infoPlistPath, { signal }))?.[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
