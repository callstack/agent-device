import { parseLocaleId } from '@agent-device/contracts/settings';
import { SETTING_RESET_STATE } from '@agent-device/contracts/settings-catalog';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { runSimctlForDevice } from './simctl-execution.ts';

/**
 * Applies a BCP 47 tag the settings contract already parsed, or `reset`. The language and region
 * live in the simulator's global preferences domain, which every app reads at launch. `simctl spawn`
 * runs `defaults` inside the simulator, so the write goes through the simulator's own preferences
 * daemon rather than a plist a running daemon would overwrite.
 */
export async function setIosLocale(
  device: DeviceInfo,
  state: string,
): Promise<Record<string, unknown>> {
  const locale = state === SETTING_RESET_STATE ? undefined : state;
  const previous = await readLocaleDefaults(device);
  if (locale === undefined) {
    // Only the keys the domain holds: deleting an absent key fails, and reset already holds there.
    for (const key of previous.keys) await runDefaults(device, ['delete', '-g', key]);
  } else {
    await runDefaults(device, ['write', '-g', 'AppleLanguages', '-array', locale]);
    await runDefaults(device, [
      'write',
      '-g',
      'AppleLocale',
      '-string',
      appleLocaleIdentifier(locale),
    ]);
  }
  return {
    locale: locale ?? null,
    previousLocale: previous.locale,
    previousLanguages: previous.languages,
    warnings: ['Running apps keep the old locale until they relaunch; run open <app> --relaunch.'],
  };
}

/** `en-IN` is `en_IN` to Foundation; a script stays joined to the language, as in `zh-Hans_CN`. */
function appleLocaleIdentifier(languageTag: string): string {
  const parts = languageTag.split('-');
  const region = parts.at(-1);
  if (parts.length < 2 || region === undefined || !/^([A-Z]{2}|\d{3})$/.test(region)) {
    return languageTag;
  }
  return `${parts.slice(0, -1).join('-')}_${region}`;
}

/**
 * The locale keys the global domain holds, read one key at a time with `defaults read`, the read a
 * hosted simulator's restricted `simctl spawn` also serves. The locale is reported as a tag
 * `settings locale` accepts, so a reset can be undone with it: Foundation keeps keywords such as
 * `@rg=inzzzz` that the command does not take, and the full list of preferred languages is
 * reported beside it.
 */
async function readLocaleDefaults(device: DeviceInfo): Promise<{
  locale: string | null;
  languages: readonly string[] | null;
  keys: readonly string[];
}> {
  const appleLocale = await readGlobalDefault(device, 'AppleLocale');
  const languages = await readGlobalDefault(device, 'AppleLanguages');
  return {
    locale:
      appleLocale === undefined ? null : acceptedLocale(appleLocale.trim().split('@')[0] ?? ''),
    languages: languages === undefined ? null : parseDefaultsArray(languages),
    keys: LOCALE_KEYS.filter(
      (key) => (key === 'AppleLocale' ? appleLocale : languages) !== undefined,
    ),
  };
}

/**
 * One key of the global domain, or undefined when the domain does not hold it. Any other failure
 * fails the read.
 */
async function readGlobalDefault(device: DeviceInfo, key: string): Promise<string | undefined> {
  const result = await runSimctlForDevice(
    device,
    ['spawn', device.id, 'defaults', 'read', '-g', key],
    { allowFailure: true },
  );
  if (isMissingGlobalKey(result, key)) return undefined;
  return requireExecSuccess(result, 'Failed to read the iOS simulator locale').stdout;
}

const GLOBAL_DOMAIN = 'kCFPreferencesAnyApplication';

/**
 * `defaults read -g <key>` exits 1 for a key the global domain does not hold. Its last stderr line
 * then names that key in one of two complete messages, with an optional "Error: " prefix and
 * trailing period:
 * - a local simulator's `defaults`: "The domain/default pair of (kCFPreferencesAnyApplication, <key>) does not exist";
 * - a Limrun instance's `defaults`: "Could not find key '<key>' in domain 'kCFPreferencesAnyApplication'".
 * Any other exit or message, such as a missing domain, is a failure.
 */
function isMissingGlobalKey(result: { exitCode: number; stderr: string }, key: string): boolean {
  if (result.exitCode !== 1) return false;
  const lastLine = result.stderr.trim().split('\n').at(-1) ?? '';
  const message = lastLine
    .trim()
    .replace(/^Error:\s*/, '')
    .replace(/\.$/, '');
  return (
    message === `The domain/default pair of (${GLOBAL_DOMAIN}, ${key}) does not exist` ||
    message === `Could not find key '${key}' in domain '${GLOBAL_DOMAIN}'`
  );
}

/** `defaults read` prints an array as an old-style plist, quoting only some items: `(\n    "en-US",\n    en\n)`. */
function parseDefaultsArray(output: string): string[] {
  return output
    .trim()
    .replaceAll(/^\(|\)$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function acceptedLocale(appleLocale: string): string | null {
  try {
    return parseLocaleId(appleLocale);
  } catch {
    return null;
  }
}

const LOCALE_KEYS = ['AppleLanguages', 'AppleLocale'] as const;

async function runDefaults(device: DeviceInfo, args: readonly string[]): Promise<void> {
  await runSimctlChecked(device, ['defaults', ...args], 'Failed to set the iOS simulator locale');
}

async function runSimctlChecked(device: DeviceInfo, args: readonly string[], message: string) {
  return requireExecSuccess(
    await runSimctlForDevice(device, ['spawn', device.id, ...args], { allowFailure: true }),
    message,
  );
}
