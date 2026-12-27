import type { PrepareMetroRuntimeResult } from '@agent-device/contracts/remote';
import type { SessionRuntimeHints } from '@agent-device/kernel/contracts';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import fs from 'node:fs';
import path from 'node:path';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { safeSessionName } from '@agent-device/host-kit/session-paths';
import { resolveMetroServerUrl, type MetroReloadTargetInput } from './metro-reload-endpoints.ts';
import {
  resolveMetroAttachServerUrl,
  type MetroAppTarget,
  type ResolvedMetroReloadServer,
} from './metro-dev-server-discovery.ts';

/** Reload control, the prepared device addresses that may reuse it, and the app the session opened. */
export type MetroSessionHints = {
  /** Absent when the session opened an app without any dev-server hint to bind. */
  controlBaseUrl?: string;
  deviceBaseUrls?: string[];
  /** The app this session opened, so a reload can ask that app's host about it. */
  app?: MetroAppTarget;
};

export type MetroSessionScope = { stateDir: string; session: string };

export type MetroSessionOptions = {
  stateDir?: string;
  session: string;
  /** The host whose state directory and working directory the session binding is read from. */
  host: HostEnvironment;
};

function resolveMetroSessionScope(options: MetroSessionOptions): MetroSessionScope {
  const { host } = options;
  return {
    stateDir: resolveDaemonPaths(options.stateDir ?? host.env.AGENT_DEVICE_STATE_DIR, {
      env: host.env,
      cwd: host.cwd,
    }).baseDir,
    session: options.session,
  };
}

function metroSessionHintsPath(stateDir: string, session: string): string {
  return path.join(stateDir, 'metro-sessions', `${safeSessionName(session)}.json`);
}

export function writeMetroSessionHints(
  options: MetroSessionScope & { hints: MetroSessionHints },
): void {
  const filePath = metroSessionHintsPath(options.stateDir, options.session);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(options.hints, null, 2)}\n`, 'utf8');
}

export function readMetroSessionHints(options: MetroSessionScope): MetroSessionHints | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      fs.readFileSync(metroSessionHintsPath(options.stateDir, options.session), 'utf8'),
    );
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const app = readStoredAppTarget(record.app);
  const deviceBaseUrls = Array.isArray(record.deviceBaseUrls)
    ? record.deviceBaseUrls.filter((value): value is string => typeof value === 'string')
    : undefined;
  const controlBaseUrl = readControlBaseUrl(record);
  if (!controlBaseUrl) return app ? { app } : undefined;
  return { controlBaseUrl, ...(deviceBaseUrls ? { deviceBaseUrls } : {}), ...(app ? { app } : {}) };
}

function readControlBaseUrl(record: Record<string, unknown>): string | undefined {
  try {
    const address =
      typeof record.controlBaseUrl === 'string' && record.controlBaseUrl
        ? record.controlBaseUrl
        : runtimeServerUrl(readStoredRuntimeHints(record));
    if (!address) return undefined;
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function readStoredAppTarget(value: unknown): MetroAppTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const platform =
    record.platform === 'ios' || record.platform === 'android' ? record.platform : undefined;
  const deviceId = typeof record.deviceId === 'string' ? record.deviceId : undefined;
  if (!platform || !deviceId) return undefined;
  const deviceKind =
    record.deviceKind === 'simulator' ||
    record.deviceKind === 'emulator' ||
    record.deviceKind === 'device'
      ? record.deviceKind
      : undefined;
  return {
    platform,
    deviceId,
    ...(deviceKind ? { deviceKind } : {}),
    ...(typeof record.appId === 'string' ? { appId: record.appId } : {}),
    ...(typeof record.simulatorSetPath === 'string'
      ? { simulatorSetPath: record.simulatorSetPath }
      : {}),
    // Only an explicit `true` says the device is hosted here; a record from before this field, or a
    // provider device, reads as not proven local.
    ...(record.hostedLocally === true ? { hostedLocally: true } : {}),
  };
}

function readStoredRuntimeHints(record: Record<string, unknown>): {
  metroHost?: string;
  metroPort?: number;
  bundleUrl?: string;
} {
  return {
    metroHost: typeof record.metroHost === 'string' ? record.metroHost : undefined,
    metroPort: typeof record.metroPort === 'number' ? record.metroPort : undefined,
    bundleUrl: typeof record.bundleUrl === 'string' ? record.bundleUrl : undefined,
  };
}

export function clearMetroSessionHints(options: MetroSessionScope): void {
  fs.rmSync(metroSessionHintsPath(options.stateDir, options.session), { force: true });
}

/**
 * Resolves the dev server a read-only attach talks to: explicit flags, then the session's binding, then
 * the address the session's app itself reports, then the default. Device-facing runtime hints are only
 * an explicit fallback.
 */
export async function resolveSessionMetroAttachServerUrl(
  scope: MetroSessionScope,
  host: HostEnvironment,
  input: MetroReloadTargetInput = {},
): Promise<ResolvedMetroReloadServer> {
  const { runtime, app } = readMetroSession(scope);
  const complete =
    input.bundleUrl !== undefined ||
    (input.metroHost !== undefined && input.metroPort !== undefined);
  return await resolveMetroAttachServerUrl({
    ...input,
    runtime: (complete ? undefined : runtime) ?? input.runtime,
    app,
    host,
  });
}

/** Reads the address and the app from the same session record. */
export function readMetroSession(options: MetroSessionOptions | MetroSessionScope): {
  runtime?: SessionRuntimeHints;
  app?: MetroAppTarget;
} {
  try {
    const scope = 'host' in options ? resolveMetroSessionScope(options) : options;
    const hints = readMetroSessionHints(scope);
    return {
      app: hints?.app,
      runtime: hints?.controlBaseUrl ? { bundleUrl: hints.controlBaseUrl } : undefined,
    };
  } catch {
    return {};
  }
}

function runtimeServerUrl(runtime: SessionRuntimeHints | undefined): string | undefined {
  const { metroHost, metroPort, bundleUrl } = runtime ?? {};
  return metroHost === undefined && metroPort === undefined && bundleUrl === undefined
    ? undefined
    : resolveMetroServerUrl({ runtime }).toString();
}

export function recordPreparedMetroSession(
  options: MetroSessionOptions,
  result: Pick<PrepareMetroRuntimeResult, 'statusUrl' | 'iosRuntime' | 'androidRuntime'>,
): void {
  try {
    const scope = resolveMetroSessionScope(options);
    const deviceBaseUrls = new Set<string>();
    for (const runtime of [result.iosRuntime, result.androidRuntime]) {
      try {
        const url = runtimeServerUrl(runtime);
        if (url) deviceBaseUrls.add(url);
      } catch {}
    }
    writeMetroSessionHints({
      ...scope,
      hints: {
        controlBaseUrl: new URL('.', result.statusUrl).toString(),
        deviceBaseUrls: [...deviceBaseUrls],
      },
    });
  } catch {}
}

export type MetroSessionOpenInput = {
  runtime: SessionRuntimeHints | undefined;
  explicitRuntime: boolean;
  sessionReused: boolean;
  /** The app the open launched, so a later reload can ask its host for the app's own address. */
  app?: MetroAppTarget;
};

/**
 * Records what `open` left behind: the address it bound, or the app it launched when it bound none. An
 * open never drops a record the session still needs, and a fresh session never inherits one.
 */
export function recordOpenedMetroSession(
  options: MetroSessionOptions,
  input: MetroSessionOpenInput,
): void {
  try {
    const scope = resolveMetroSessionScope(options);
    const stored = readMetroSessionHints(scope);
    const app = input.app ? keepProvenHost(input.app, stored?.app) : undefined;
    const url = runtimeServerUrl(input.runtime);
    // A prepared binding may publish a different device URL from the reload control address.
    const reuse = input.sessionReused || (url && stored?.deviceBaseUrls?.includes(url));
    if (url && (input.explicitRuntime || !stored?.controlBaseUrl || !reuse)) {
      writeMetroSessionHints({ ...scope, hints: { controlBaseUrl: url, ...(app ? { app } : {}) } });
    } else if (app) {
      writeMetroSessionHints({ ...scope, hints: { ...(reuse ? stored : undefined), app } });
    } else if (!reuse) {
      clearMetroSessionHints(scope);
    }
  } catch {}
}

/**
 * Keeps the host trait an earlier open proved for the same device. An open that resolves the device
 * from the session rather than from an inventory reports nothing about where it runs, and that silence
 * must not erase what was already proven about this device.
 */
function keepProvenHost(app: MetroAppTarget, stored: MetroAppTarget | undefined): MetroAppTarget {
  if (app.hostedLocally !== undefined) return app;
  if (!stored || stored.deviceId !== app.deviceId) return app;
  return stored.hostedLocally === undefined ? app : { ...app, hostedLocally: stored.hostedLocally };
}

export function clearMetroSessionHintsQuietly(options: MetroSessionOptions): void {
  try {
    clearMetroSessionHints(resolveMetroSessionScope(options));
  } catch {}
}
