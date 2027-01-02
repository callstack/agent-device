import type { SimulatorAppListOptions, SimulatorAppMetadata } from './tool-provider-types.ts';
import { isIosFamily, isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { AppsFilter } from '@agent-device/contracts/device';
import { iosSystemSurfaceHost } from '@agent-device/contracts/ios-system-surface';
import {
  createAppResolutionCache,
  type AppResolutionCacheScope,
} from '@agent-device/provision-kit/app-resolution-cache';
import type { IosAppInfo } from './app-info.ts';
import { filterAppleAppsByBundlePrefix } from './app-filter.ts';
import { buildAppNotInstalledError } from './app-resolution-error.ts';
import { macOsDesktop } from './macos-desktop.ts';
import { resolveAppleToolProvider } from './tool-provider.ts';
import { resolveIosPhysicalDeviceControl } from './physical-device-control.ts';

const ALIASES: Record<string, string> = {
  settings: 'com.apple.Preferences',
};
const AGENT_DEVICE_RUNNER_BUNDLE_PREFIX = 'com.callstack.agentdevice.runner';

const iosAppResolutionCache = createAppResolutionCache<string>();

function iosAppResolutionScope(device: DeviceInfo): AppResolutionCacheScope {
  return { platform: 'ios', deviceId: device.id, variant: device.kind };
}

export async function invalidateIosAppResolutionCache<T>(
  device: DeviceInfo,
  fn: () => Promise<T>,
): Promise<T> {
  return await iosAppResolutionCache.invalidateWhile(iosAppResolutionScope(device), fn);
}

type IosAppResolutionOptions = Readonly<{
  /**
   * On a simulator or device, answer only with an app installed on it now. An exact bundle id is
   * matched against the installed apps before display names, so `Booking.com` resolves
   * instead of passing through; no earlier resolution is reused, and a target nothing installed
   * matches is refused rather than returned as a literal id. The macOS host ignores it and resolves
   * through `resolveMacOsApp`.
   */
  installedOnly?: boolean;
}>;

export async function resolveIosApp(
  device: DeviceInfo,
  app: string,
  options: IosAppResolutionOptions = {},
): Promise<string> {
  if (isMacOs(device)) {
    return await macOsDesktop().resolveApp(app);
  }
  const trimmed = app.trim();
  const alias = resolveIosAppAlias(trimmed);
  const cacheScope = iosAppResolutionScope(device);
  if (!options.installedOnly && trimmed.includes('.')) return trimmed;
  if (!options.installedOnly && alias !== trimmed) return alias;
  const lookup = iosAppResolutionCache.lookup(cacheScope, trimmed);
  if (!options.installedOnly) {
    const cached = lookup.get();
    if (cached) return cached;
  }

  const list =
    device.kind === 'simulator'
      ? await requireSimulatorApps(device)
      : await resolveIosPhysicalDeviceControl(device).listApps(device, 'all');
  return lookup.set(matchInstalledIosApp(list, app, trimmed, alias));
}

/**
 * The installed app a target names: an exact bundle id before any display name, and an alias
 * by its resolved bundle id.
 */
function matchInstalledIosApp(
  list: readonly IosAppInfo[],
  app: string,
  trimmed: string,
  alias: string,
): string {
  const isAlias = alias !== trimmed;
  if (list.some((entry) => entry.bundleId === alias)) {
    return alias;
  }
  if (isAlias) throw buildAppNotInstalledError(app);
  const matches = list.filter((entry) => entry.name.toLowerCase() === trimmed.toLowerCase());
  const match = matches[0];
  if (match !== undefined && matches.length === 1) return match.bundleId;
  if (matches.length > 1) {
    throw new AppError('INVALID_ARGS', `Multiple apps matched "${app}"`, { matches });
  }
  throw buildAppNotInstalledError(app);
}

export { buildAppNotInstalledError };

/**
 * Resolves an app only when it is installed on this booted simulator, by the `installedOnly` rule.
 * Device selection probes candidates with it, so a missing or ambiguous app and an app list `simctl`
 * could not produce all answer "not here" rather than failing the selection.
 */
export async function findIosSimulatorInstalledApp(
  device: DeviceInfo,
  app: string,
): Promise<string | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator' || device.booted !== true) {
    return undefined;
  }
  if (!app.trim()) return undefined;
  try {
    return await resolveIosApp(device, app, { installedOnly: true });
  } catch (error) {
    if (isUnresolvedInstalledApp(error)) return undefined;
    throw error;
  }
}

function isUnresolvedInstalledApp(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  return (
    error.code === 'APP_NOT_INSTALLED' ||
    error.details?.reason === APP_RESOLUTION_REASONS.appListUnreadable.reason ||
    Array.isArray(error.details?.matches)
  );
}

function resolveIosAppAlias(app: string): string {
  const trimmed = app.trim();
  return ALIASES[trimmed.toLowerCase()] ?? app;
}

// Bounded so an error-path probe never turns into a long wait.
const IOS_FOREGROUND_APP_PROBE_TIMEOUT_MS = 3_000;
const UIKIT_APPLICATION_JOB_PATTERN = /UIKitApplication:([^[\s]+)\[/;

/**
 * Identifies the sole installed app currently running on a booted simulator,
 * for enriching error hints — never for functional resolution (ambiguity
 * must fail, not guess).
 *
 * `launchctl list` reports every running job, including simulator-internal
 * services (Spotlight, widget renderers, parental controls) that are not
 * real apps. Cross-referencing against `simctl listapps` (the installed-app
 * registry) filters those out without hardcoding a system bundle-id
 * denylist that would drift across iOS versions. Returns `undefined`
 * whenever this isn't a single confident answer: no running app, more than
 * one, or the probe itself failed.
 */
export async function detectSoleRunningIosSimulatorApp(
  device: DeviceInfo,
): Promise<IosAppInfo | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator' || device.booted !== true) {
    return undefined;
  }

  // Both probes are bounded, but a timeout still REJECTS (exec.ts's
  // `allowFailure` only suppresses non-zero exit codes, not a timeout or a
  // spawn failure) — this is an error-path enrichment, so any throw here
  // must fall back to "inconclusive", never propagate and replace the
  // caller's deterministic error with a probe failure.
  try {
    const [jobs, installedApps] = await Promise.all([
      listRunningIosSimulatorApplicationJobs(device),
      listSimulatorApps(device, { timeoutMs: IOS_FOREGROUND_APP_PROBE_TIMEOUT_MS }),
    ]);
    const runningBundleIds = jobs?.map((job) => job.bundleId) ?? [];
    if (runningBundleIds.length === 0) return undefined;

    const installedById = new Map(installedApps.map((app) => [app.bundleId, app] as const));
    const candidates = new Map<string, IosAppInfo>();
    for (const bundleId of runningBundleIds) {
      const app = installedById.get(bundleId);
      if (app) candidates.set(app.bundleId, app);
    }
    return candidates.size === 1 ? [...candidates.values()][0] : undefined;
  } catch {
    return undefined;
  }
}

export function isSimulatorAppOwner(bundleId: string): boolean {
  return (
    !!bundleId &&
    !/[\s[]/.test(bundleId) &&
    bundleId !== 'com.apple.springboard' &&
    !bundleId.startsWith(AGENT_DEVICE_RUNNER_BUNDLE_PREFIX) &&
    !iosSystemSurfaceHost(bundleId)
  );
}

/**
 * The installed apps whose running process is `pid` on a booted simulator: the apps a
 * foreground-owner read could have named. The automation runner and registered system-surface hosts
 * are never the app under test, and SpringBoard runs no app job. A failed probe rejects, so a caller
 * can tell it from a pid that no installed app runs as.
 */
export async function listRunningIosSimulatorAppsForPid(
  device: DeviceInfo,
  pid: number,
): Promise<string[]> {
  const [jobs, installedApps] = await Promise.all([
    listRunningIosSimulatorApplicationJobs(device),
    listSimulatorApps(device, { timeoutMs: IOS_FOREGROUND_APP_PROBE_TIMEOUT_MS }),
  ]);
  if (!jobs) throw new AppError('COMMAND_FAILED', 'Could not list the simulator app processes');
  const installed = new Set(installedApps.map((app) => app.bundleId));
  const owners = new Set<string>();
  for (const job of jobs) {
    if (job.pid !== pid || !installed.has(job.bundleId)) continue;
    if (!isSimulatorAppOwner(job.bundleId)) continue;
    owners.add(job.bundleId);
  }
  return [...owners];
}

/** The app jobs `launchctl list` reports, or `undefined` when the probe exits non-zero. */
async function listRunningIosSimulatorApplicationJobs(
  device: DeviceInfo,
): Promise<Array<{ pid: number; bundleId: string }> | undefined> {
  const { runSimctlForDevice } = await import('./simctl-execution.ts');
  const result = await runSimctlForDevice(device, ['spawn', device.id, 'launchctl', 'list'], {
    allowFailure: true,
    timeoutMs: IOS_FOREGROUND_APP_PROBE_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) return undefined;
  const jobs: Array<{ pid: number; bundleId: string }> = [];
  for (const line of result.stdout.split('\n')) {
    const bundleId = UIKIT_APPLICATION_JOB_PATTERN.exec(line)?.[1];
    if (!bundleId) continue;
    // A job that is not running reports `-` as its pid (NaN here), so it matches no owner pid.
    jobs.push({ pid: Number(line.trim().split(/\s+/)[0]), bundleId });
  }
  return jobs;
}

/**
 * The installed app that owns `url`'s scheme, when exactly one does. `timeoutMs` is one deadline
 * shared by the app listing and every Info.plist read; a spawn it cuts short or `signal` aborts
 * rejects the lookup.
 */
export async function resolveIosSimulatorDeepLinkBundleId(
  device: DeviceInfo,
  url: string,
  options: SimulatorAppListOptions = {},
): Promise<string | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator') return undefined;
  const scheme = parseUrlScheme(url);
  if (!scheme) return undefined;

  const { remainingLookupBudget } = await import('./simulator-app-budget.ts');
  const remaining = remainingLookupBudget(options);
  const apps = (await listSimulatorAppMetadata(device, remaining())).filter(
    (app) => !app.bundleId.startsWith(AGENT_DEVICE_RUNNER_BUNDLE_PREFIX),
  );
  // User apps take precedence. Avoid downloading every system plist over a remote lease.
  for (const user of [true, false]) {
    const candidates = apps.filter((app) => (app.applicationType === 'User') === user);
    const matches = await findSchemeOwners(device, candidates, scheme, remaining);
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

async function findSchemeOwners(
  device: DeviceInfo,
  candidates: SimulatorAppMetadata[],
  scheme: string,
  remaining: () => SimulatorAppListOptions,
): Promise<string[]> {
  const matches: string[] = [];
  for (const app of candidates) {
    const schemes = await readInstalledAppUrlSchemes(device, app.bundleId, remaining(), app.path);
    if (!schemes.has(scheme)) continue;
    matches.push(app.bundleId);
    if (matches.length === 2) break;
  }
  return matches;
}

const EXPO_DEV_CLIENT_SCHEME_PREFIX = 'exp+';

/** Resolves the app's sole, uniquely owned exp+ scheme within one shared deadline. */
export async function resolveIosSimulatorExpoDevClientScheme(
  device: DeviceInfo,
  bundleId: string,
  options: SimulatorAppListOptions = {},
): Promise<string | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator') return undefined;
  const { remainingLookupBudget } = await import('./simulator-app-budget.ts');
  const remaining = remainingLookupBudget(options);
  const schemes = await readInstalledAppUrlSchemes(device, bundleId, remaining());
  const devClientSchemes = [...schemes].filter(
    (scheme) =>
      scheme.startsWith(EXPO_DEV_CLIENT_SCHEME_PREFIX) &&
      scheme.length > EXPO_DEV_CLIENT_SCHEME_PREFIX.length,
  );
  if (devClientSchemes.length !== 1) return undefined;
  const scheme = devClientSchemes[0];
  const owner = await resolveIosSimulatorDeepLinkBundleId(device, `${scheme}://`, remaining());
  return owner === bundleId ? scheme : undefined;
}

async function readInstalledAppUrlSchemes(
  device: DeviceInfo,
  bundleId: string,
  options: SimulatorAppListOptions,
  appPath?: string,
): Promise<Set<string>> {
  const plist = await resolveAppleToolProvider().simulatorApps.readInfoPlist({
    device,
    bundleId,
    appPath,
    ...options,
  });
  return urlSchemesFromPlist(plist);
}

function urlSchemesFromPlist(plist: Record<string, unknown> | null): Set<string> {
  const schemes = new Set<string>();
  const types = plist?.CFBundleURLTypes;
  if (!Array.isArray(types)) return schemes;
  for (const type of types) {
    if (!Array.isArray(type?.CFBundleURLSchemes)) continue;
    for (const value of type.CFBundleURLSchemes) {
      if (typeof value === 'string' && value.trim()) schemes.add(value.trim().toLowerCase());
    }
  }
  return schemes;
}

function parseUrlScheme(url: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url.trim());
  return match?.[1]?.toLowerCase();
}

/**
 * `timeoutMs` bounds a simulator's `simctl listapps` read; `signal` cancels an iOS read: a
 * physical read refuses an already-aborted signal or ends an in-flight `devicectl` read. The
 * macOS host ignores both.
 */
export async function listIosApps(
  device: DeviceInfo,
  filter: AppsFilter,
  options?: SimulatorAppListOptions,
): Promise<IosAppInfo[]> {
  if (isMacOs(device)) {
    return await macOsDesktop().listApps(filter);
  }
  if (device.kind === 'simulator') {
    const apps = await listSimulatorApps(device, options);
    return filterAppleAppsByBundlePrefix(apps, filter);
  }
  return await resolveIosPhysicalDeviceControl(device).listApps(device, filter, options?.signal);
}

async function listSimulatorApps(
  device: DeviceInfo,
  options?: SimulatorAppListOptions,
): Promise<IosAppInfo[]> {
  const apps = await listSimulatorAppMetadata(device, options);
  return apps.map((app) => ({
    bundleId: app.bundleId,
    name: app.name,
  }));
}

const APP_RESOLUTION_REASONS = {
  // `simctl` produced no list of the simulator's installed apps, so the app could not be resolved.
  appListUnreadable: { reason: 'app-list-unreadable' },
} as const satisfies ReasonTable<'apple app resolution'>;

/**
 * The installed apps an app resolution matches against. A listing `simctl` could not produce is a
 * failure of its own, never an empty list: reading it as one would report an installed app missing.
 */
async function requireSimulatorApps(device: DeviceInfo): Promise<IosAppInfo[]> {
  const read = await resolveAppleToolProvider().simulatorApps.list(device);
  if (read.type === 'unreadable') {
    throw new AppError('COMMAND_FAILED', `Could not list the apps installed on ${device.id}`, {
      reason: APP_RESOLUTION_REASONS.appListUnreadable.reason,
      deviceId: device.id,
      exitCode: read.exitCode,
      stderr: read.stderr,
      hint: 'Check that the simulator is booted and that `xcrun simctl listapps <udid>` answers, then retry.',
    });
  }
  return read.apps.map((app) => ({ bundleId: app.bundleId, name: app.name }));
}

async function listSimulatorAppMetadata(
  device: DeviceInfo,
  options?: SimulatorAppListOptions,
): Promise<SimulatorAppMetadata[]> {
  const read = await resolveAppleToolProvider().simulatorApps.list(device, options);
  return read.type === 'listed' ? read.apps : [];
}

/**
 * The open target of a macOS app device (ADR 0035): its own app, which a link alone also opens.
 * The installed macOS leaf resolves it; naming another app is refused before anything launches.
 */
export async function resolveMacOsAppDeviceOpenTarget(
  device: DeviceInfo,
  target: string | undefined,
): Promise<{ appBundleId: string; appName?: string }> {
  return await macOsDesktop().resolveAppDeviceOpenTarget(device, target);
}
