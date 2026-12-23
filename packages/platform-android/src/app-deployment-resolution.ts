import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  createAppResolutionCache,
  type AppResolutionCacheScope,
} from '@agent-device/provision-kit/app-resolution-cache';
import { runAndroidShell } from './adb.ts';
import { throwIfAdbDeviceMissing } from './adb-failure.ts';
import { classifyAndroidAppTarget } from './open-target.ts';

const ALIASES: Record<string, { type: 'intent' | 'package'; value: string }> = {
  settings: { type: 'intent', value: 'android.settings.SETTINGS' },
};
export const androidAppsDiscoveryHint =
  'Run agent-device apps --platform android to discover the installed package name, then retry open with that exact package.';
const ANDROID_AMBIGUOUS_APP_HINT =
  'Run agent-device apps --platform android to see the exact installed package names before retrying open.';

export type AndroidAppResolution = { type: 'intent' | 'package'; value: string };

const androidAppResolutionCache = createAppResolutionCache<AndroidAppResolution>();

function androidAppResolutionScope(device: DeviceInfo): AppResolutionCacheScope {
  return { platform: 'android', deviceId: device.id, variant: device.target ?? '' };
}

/** Brackets one package mutation so fuzzy target identity cannot survive it. */
export async function withAndroidAppResolutionCacheInvalidated<Result>(
  device: DeviceInfo,
  operation: () => Promise<Result>,
): Promise<Result> {
  return await androidAppResolutionCache.invalidateWhile(
    androidAppResolutionScope(device),
    operation,
  );
}

type AndroidAppResolutionOptions = Readonly<{
  /**
   * Answer with a package installed on the device now, or with the intent an alias names, which a
   * caller that needs a package must refuse. A package-shaped target is checked against the
   * installed packages instead of passing through, and no earlier resolution is reused, so an app
   * uninstalled since is refused.
   */
  installedOnly?: boolean;
  signal?: AbortSignal;
  /** The user whose installed packages an `installedOnly` lookup reads; the device default without it. */
  userId?: number;
}>;

/** Resolves aliases and fuzzy display names to an Android intent or installed package. */
export async function resolveAndroidApp(
  device: DeviceInfo,
  app: string,
  options: AndroidAppResolutionOptions = {},
): Promise<AndroidAppResolution> {
  const trimmed = app.trim();
  const packageShaped = classifyAndroidAppTarget(trimmed) === 'package';
  if (packageShaped && !options.installedOnly) return { type: 'package', value: trimmed };

  const alias = ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;

  const cacheScope = androidAppResolutionScope(device);
  const lookup = androidAppResolutionCache.lookup(cacheScope, trimmed);
  const cached = options.installedOnly ? undefined : lookup.get();
  if (cached) return cached;

  const userArgs = options.userId === undefined ? [] : ['--user', String(options.userId)];
  const result = await runAndroidShell(device, ['pm', 'list', 'packages', ...userArgs], {
    signal: options.signal,
  });
  throwIfAdbDeviceMissing(result);
  const packages = result.stdout
    .split('\n')
    .map((line: string) => line.replace('package:', '').trim())
    .filter(Boolean);
  // The cache is device-wide, so only a device-default listing may answer a later lookup.
  const remember = (resolution: AndroidAppResolution): AndroidAppResolution =>
    options.userId === undefined ? lookup.set(resolution) : resolution;
  if (packageShaped) {
    if (!packages.includes(trimmed)) throw androidAppNotInstalledError(app);
    return remember({ type: 'package', value: trimmed });
  }

  const matches = packages.filter((pkg: string) =>
    pkg.toLowerCase().includes(trimmed.toLowerCase()),
  );
  const match = matches[0];
  if (match !== undefined && matches.length === 1) {
    return remember({ type: 'package', value: match });
  }

  if (matches.length > 1) {
    throw new AppError('INVALID_ARGS', `Multiple packages matched "${app}"`, {
      matches,
      hint: ANDROID_AMBIGUOUS_APP_HINT,
    });
  }

  throw androidAppNotInstalledError(app);
}

function androidAppNotInstalledError(app: string): AppError {
  return new AppError('APP_NOT_INSTALLED', `No package found matching "${app}"`, {
    hint: androidAppsDiscoveryHint,
    dispatched: 'no',
  });
}

/** Produces a readable display label when an Android provider reports only a package id. */
export function inferAndroidAppName(packageName: string): string {
  const ignoredTokens = new Set([
    'com',
    'android',
    'google',
    'app',
    'apps',
    'service',
    'services',
    'mobile',
    'client',
  ]);
  const tokens = packageName
    .split('.')
    .flatMap((segment) => segment.split(/[_-]+/))
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  let chosen = tokens.at(-1) ?? packageName;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token && !ignoredTokens.has(token)) {
      chosen = token;
      break;
    }
  }
  return chosen
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
