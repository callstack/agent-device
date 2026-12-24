import type { DeviceInfo } from '@agent-device/kernel/device';
import { runAndroidShell } from './adb.ts';
import { throwIfAdbDeviceMissing } from './adb-failure.ts';
import { parseAndroidActivityComponents } from './app-parsers.ts';
import { ANDROID_INFO_CATEGORY, androidLaunchIntentCategories } from './launcher-categories.ts';

type AndroidLauncherQueryOptions = Readonly<{ signal: AbortSignal; launchArgs?: string[] }>;

/**
 * The activity Android's own launch intent names for the package: the first match of the first
 * category that has one, as `PackageManager.getLaunchIntentForPackage` picks it. It is never
 * Android's chooser, however many activities match.
 */
export async function resolveAndroidLauncher(
  device: DeviceInfo,
  packageName: string,
  options: AndroidLauncherQueryOptions,
) {
  const matches = await Promise.all(
    androidLaunchIntentCategories(device.target).map(async (category) => ({
      category,
      components: await queryAndroidActivities(device, packageName, category, options),
    })),
  );
  const chosen = matches.find((match) => match.components.length > 0);
  if (!chosen) return undefined;
  const component = chosen.components[0]!;
  const launchers =
    matches.find((match) => match.category !== ANDROID_INFO_CATEGORY && match.components.length > 0)
      ?.components ?? [];
  return {
    component,
    category: chosen.category,
    otherLauncherActivities:
      launchers.length > 1 ? launchers.filter((launcher) => launcher !== component) : [],
  };
}

async function queryAndroidActivities(
  device: DeviceInfo,
  packageName: string,
  category: string,
  { signal, launchArgs = [] }: AndroidLauncherQueryOptions,
): Promise<string[]> {
  // The launch args can name the user `am start` launches for, so the query reads that user.
  const userFlag = launchArgs.indexOf('--user');
  const result = await runAndroidShell(
    device,
    [
      'cmd',
      'package',
      'query-activities',
      '--brief',
      ...(userFlag === -1 ? [] : launchArgs.slice(userFlag, userFlag + 2)),
      '-a',
      'android.intent.action.MAIN',
      '-c',
      category,
      packageName,
    ],
    { allowFailure: true, signal },
  );
  throwIfAdbDeviceMissing(result);
  return result.exitCode === 0 ? parseAndroidActivityComponents(result.stdout, packageName) : [];
}
