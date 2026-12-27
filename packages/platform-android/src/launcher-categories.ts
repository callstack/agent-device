import type { DeviceInfo, DeviceTarget } from '@agent-device/kernel/device';
import { runAndroidShell } from './adb.ts';
import type { AndroidAdbExecutorResult } from './adb-transport.ts';
import { parseAndroidLaunchablePackages } from './app-parsers.ts';
import { androidAdbResultError, isAdbHostRefusal, throwIfAdbDeviceMissing } from './adb-failure.ts';

const ANDROID_LAUNCHER_CATEGORY = 'android.intent.category.LAUNCHER';
const ANDROID_LEANBACK_CATEGORY = 'android.intent.category.LEANBACK_LAUNCHER';
const ANDROID_INFO_CATEGORY = 'android.intent.category.INFO';

/**
 * What a launcher probe may be keyed on: the discovered `DeviceInfo` targets plus the `auto`
 * listing target. A target Android cannot run (desktop) reads the unknown-target probe order.
 */
type AndroidLauncherQuery = 'mobile' | 'tv' | 'auto' | DeviceTarget | undefined;

/**
 * Launcher categories whose MAIN activities count as launchable for a target, in probe order.
 * The first entry is the launch category. With `includeFallbackCategories` the list also carries
 * the secondary categories, which form the listing union and the launch fallback: a Fire OS app
 * can register under either TV launcher category, so a leanback-only probe misses LAUNCHER-only
 * apps, and an unknown-target probe keeps LAUNCHER first.
 */
function androidLauncherCategories(
  target: AndroidLauncherQuery,
  options: { includeFallbackCategories?: boolean } = {},
): [string, ...string[]] {
  if (target === 'tv') {
    return options.includeFallbackCategories
      ? [ANDROID_LEANBACK_CATEGORY, ANDROID_LAUNCHER_CATEGORY]
      : [ANDROID_LEANBACK_CATEGORY];
  }
  if (target === 'mobile') {
    return [ANDROID_LAUNCHER_CATEGORY];
  }
  return options.includeFallbackCategories
    ? [ANDROID_LAUNCHER_CATEGORY, ANDROID_LEANBACK_CATEGORY]
    : [ANDROID_LAUNCHER_CATEGORY];
}

/** The category a launch for this target starts with, without any fallback categories. */
export function androidLaunchCategory(target: AndroidLauncherQuery): string {
  return androidLauncherCategories(target)[0];
}

/** The `cmd package` read of the MAIN activities under a category, of one package when named. */
function androidActivityQueryArgs(
  category: string,
  { packageName, userArgs = [] }: Readonly<{ packageName?: string; userArgs?: string[] }> = {},
): string[] {
  return [
    'cmd',
    'package',
    'query-activities',
    '--brief',
    ...userArgs,
    '-a',
    'android.intent.action.MAIN',
    '-c',
    category,
    ...(packageName ? [packageName] : []),
  ];
}

/** The packages with a MAIN activity under a launcher category that counts for the target. */
export async function listAndroidLaunchablePackages(
  runShell: (args: string[], options: { allowFailure: true }) => Promise<AndroidAdbExecutorResult>,
  target: AndroidLauncherQuery,
): Promise<Set<string>> {
  const packages = await Promise.all(
    androidLauncherCategories(target, { includeFallbackCategories: true }).map(async (category) => {
      const result = await runShell(androidActivityQueryArgs(category), { allowFailure: true });
      if (result.exitCode === 0) return parseAndroidLaunchablePackages(result.stdout);
      // A read the device never answered must not list as "no apps".
      const error = androidAdbResultError('Android device unavailable', result);
      if (isAdbHostRefusal(error) || error.details?.adbFailure === 'connection_dropped')
        throw error;
      return [];
    }),
  );
  return new Set(packages.flat());
}

type AndroidLauncherResolution =
  /** A read did not answer, as on a device without `cmd` (Android 6), so it rules nothing out. */
  | { kind: 'unanswered' }
  | { kind: 'no-activity' }
  | { kind: 'activity'; component: string; category: string; otherLauncherActivities: string[] };

/**
 * The activity Android's own launch intent names for the package: the first match of the first
 * category that has one. `getLeanbackLaunchIntentForPackage` reads LEANBACK_LAUNCHER, and
 * `getLaunchIntentForPackage` reads INFO, then LAUNCHER.
 */
export async function resolveAndroidLauncher(
  device: DeviceInfo,
  packageName: string,
  options: Readonly<{ signal: AbortSignal; launchArgs?: string[] }>,
): Promise<AndroidLauncherResolution> {
  const categories = androidLauncherCategories(device.target, {
    includeFallbackCategories: true,
  }).flatMap((category) =>
    category === ANDROID_LAUNCHER_CATEGORY ? [ANDROID_INFO_CATEGORY, category] : [category],
  );
  const reads = await Promise.all(
    categories.map(async (category) => ({
      category,
      components: await queryAndroidActivities(device, packageName, category, options),
    })),
  );
  const matches: { category: string; components: string[] }[] = [];
  for (const { category, components } of reads) {
    if (!components) return { kind: 'unanswered' };
    matches.push({ category, components });
  }
  const chosen = matches.find((match) => match.components.length > 0);
  const component = chosen?.components[0];
  if (!chosen || !component) return { kind: 'no-activity' };
  const launchers = matches
    .filter((match) => match.category !== ANDROID_INFO_CATEGORY)
    .flatMap((match) => match.components);
  return {
    kind: 'activity',
    component,
    category: chosen.category,
    otherLauncherActivities: [...new Set(launchers)].filter((launcher) => launcher !== component),
  };
}

/** The matching components in Android's order, or undefined when the device did not answer. */
async function queryAndroidActivities(
  device: DeviceInfo,
  packageName: string,
  category: string,
  { signal, launchArgs = [] }: Readonly<{ signal: AbortSignal; launchArgs?: string[] }>,
): Promise<string[] | undefined> {
  // The launch args can name the user `am start` launches for, so the query reads that user.
  const userFlag = launchArgs.indexOf('--user');
  const userArgs = userFlag === -1 ? [] : launchArgs.slice(userFlag, userFlag + 2);
  const result = await runAndroidShell(
    device,
    androidActivityQueryArgs(category, { packageName, userArgs }),
    { allowFailure: true, signal },
  );
  throwIfAdbDeviceMissing(result);
  const lines = result.stdout.split('\n').map((line) => line.trim());
  // Before Android 7, adb reports exit 0 for a missing command, so only the list itself answers.
  const answered = lines.some((line) => /^(No activities found|\d+ activities found:)$/.test(line));
  if (result.exitCode !== 0 || !answered) return undefined;
  return lines.filter((line) => line.startsWith(`${packageName}/`));
}
