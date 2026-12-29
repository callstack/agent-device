import { resolveAppsFilter, type AppsFilter } from '@agent-device/contracts/device';
import { androidAdbResultError, runAdbShell, type AndroidAdbExecutor } from './adb-executor.ts';
import { parseAndroidUserInstalledPackages } from './app-parsers.ts';
import { inferAndroidAppName } from './app-deployment-resolution.ts';
import { listAndroidLaunchablePackages } from './launcher-categories.ts';

export type AndroidAppListFilter = AppsFilter;
export type AndroidAppListTarget = 'mobile' | 'tv' | 'auto';

export type AndroidAppListOptions = {
  filter?: AndroidAppListFilter;
  target?: AndroidAppListTarget;
};

export async function listAndroidAppsWithAdb(
  adb: AndroidAdbExecutor,
  options: AndroidAppListOptions = {},
): Promise<Array<{ package: string; name: string }>> {
  const [launchable, installed] = await Promise.allSettled([
    listAndroidLaunchablePackages(
      (args, shellOptions) => runAdbShell(adb, args, shellOptions),
      options.target ?? 'auto',
    ),
    resolveAppsFilter(options.filter) === 'user-installed'
      ? listAndroidUserInstalledPackagesWithAdb(adb)
      : undefined,
  ]);
  if (launchable.status === 'rejected') throw launchable.reason;
  if (installed.status === 'rejected') throw installed.reason;

  const packageIds = installed.value
    ? installed.value.filter((pkg) => launchable.value.has(pkg))
    : Array.from(launchable.value);
  return packageIds
    .map((packageName) => ({ package: packageName, name: inferAndroidAppName(packageName) }))
    .sort((a, b) => a.package.localeCompare(b.package));
}

async function listAndroidUserInstalledPackagesWithAdb(adb: AndroidAdbExecutor): Promise<string[]> {
  const result = await runAdbShell(adb, ['pm', 'list', 'packages', '-3'], { allowFailure: true });
  if (result.exitCode !== 0) {
    throw androidAdbResultError('Failed to list Android user-installed apps', result);
  }
  return parseAndroidUserInstalledPackages(result.stdout);
}
