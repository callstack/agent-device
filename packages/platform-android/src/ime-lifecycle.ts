import { parseAndroidAdbArgv } from './adb-transport.ts';
import { requireAndroidAdbHost, runAndroidHostAdb } from './adb-host.ts';

export {
  restoreAndroidTestIme,
  restoreOrphanedAndroidTestImeOnDaemonStartup,
} from './ime-restore.ts';
export {
  ANDROID_TEST_IME_SETTINGS_KEYS,
  readAndroidDefaultInputMethod,
} from './ime-settings-record.ts';
export {
  isAndroidTestImeActive,
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
} from './ime-state.ts';

// Serials only, with no full-inventory name, boot-state, or target probes.
export async function listAndroidAdbSerialsQuick(): Promise<string[]> {
  const devices = await observeAndroidAdbDevices();
  return devices?.filter(({ state }) => state === 'device').map(({ serial }) => serial) ?? [];
}

/** Includes offline and unauthorized rows. Undefined means adb did not establish its inventory. */
export async function observeAndroidAdbDevices(
  signal?: AbortSignal,
): Promise<readonly { serial: string; state: string }[] | undefined> {
  requireAndroidAdbHost();
  try {
    const result = await runAndroidHostAdb(parseAndroidAdbArgv(['devices']), {
      timeoutMs: 5_000,
      signal,
    });
    const [header, ...rows] = result.stdout.trim().split(/\r?\n/);
    if (header?.trim() !== 'List of devices attached') return undefined;
    const devices: { serial: string; state: string }[] = [];
    for (const row of rows) {
      const [serial, state] = row.trim().split(/\s+/);
      if (!serial || !state) return undefined;
      devices.push({ serial, state });
    }
    return devices;
  } catch {
    return undefined;
  }
}
