import { AppError } from '@agent-device/kernel/errors';
import type { MetroRuntimeHints } from './metro-types.ts';
import {
  resolveRuntimeServerUrl,
  trimRuntimeValue,
} from '@agent-device/host-kit/runtime-transport-hints';

export const DEFAULT_METRO_HOST = 'localhost';
export const DEFAULT_METRO_PORT = 8081;
// Expo apps load JS through this virtual entry; index.bundle fails on Expo dev servers.
export const EXPO_VIRTUAL_ENTRY_BUNDLE_PATH = '.expo/.virtual-metro-entry.bundle';

export type MetroReloadTargetInput = {
  metroHost?: string;
  metroPort?: number | string;
  bundleUrl?: string;
  runtime?: MetroRuntimeHints;
};

export type MetroReloadEndpoints = {
  serverUrl: URL;
  reloadUrl: string;
  messageSocketUrl: string;
};

export function parsePort(value: number | string | undefined, fallback: number): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new AppError('INVALID_ARGS', `Invalid Metro port: ${String(value)}. Use 1-65535.`);
  }
  return parsed;
}

/**
 * Whether the caller or the session already names a dev server: a bundle URL, a host, or a port from
 * either. When this is false, nothing is bound, and resolving a reload target needs a discovery step
 * rather than a default address.
 */
export function isMetroTargetBound(input: MetroReloadTargetInput): boolean {
  return (
    namesDevServer(input) ||
    trimRuntimeValue(input.runtime?.bundleUrl) !== undefined ||
    trimRuntimeValue(input.runtime?.metroHost) !== undefined ||
    input.runtime?.metroPort !== undefined
  );
}

function namesDevServer(input: MetroReloadTargetInput): boolean {
  // `parsePort` treats an empty or blank port as absent, and so does this: a caller that sent
  // nothing must reach discovery rather than resolve to the default address.
  return (
    trimRuntimeValue(input.bundleUrl) !== undefined ||
    trimRuntimeValue(input.metroHost) !== undefined ||
    (input.metroPort !== undefined && trimRuntimeValue(String(input.metroPort)) !== undefined)
  );
}

// Explicit flags win over session runtime hints, which win over localhost:8081.
export function resolveMetroServerUrl(input: MetroReloadTargetInput): URL {
  const explicitBundleUrl = trimRuntimeValue(input.bundleUrl);
  const bundleUrl = explicitBundleUrl ?? input.runtime?.bundleUrl;
  const serverUrl = resolveRuntimeServerUrl({
    bundleUrl,
    metroHost:
      trimRuntimeValue(input.metroHost) ??
      (explicitBundleUrl ? undefined : trimRuntimeValue(input.runtime?.metroHost)) ??
      (bundleUrl ? undefined : DEFAULT_METRO_HOST),
    metroPort:
      input.metroPort !== undefined
        ? parsePort(input.metroPort, DEFAULT_METRO_PORT)
        : explicitBundleUrl
          ? undefined
          : (input.runtime?.metroPort ?? (bundleUrl ? undefined : DEFAULT_METRO_PORT)),
  });
  if (!serverUrl) {
    throw new AppError('INVALID_ARGS', 'Unable to resolve Metro host and port for reload.');
  }
  return serverUrl;
}

export function resolveMetroReloadEndpoints(input: MetroReloadTargetInput): MetroReloadEndpoints {
  return buildMetroReloadEndpoints(resolveMetroServerUrl(input));
}

/** The reload control endpoints of one dev-server address, keeping its mount prefix. */
export function buildMetroReloadEndpoints(serverUrl: URL): MetroReloadEndpoints {
  const prefix = serverUrl.pathname.replace(/\/+$/, '');
  const reloadUrl = new URL(serverUrl);
  reloadUrl.pathname = `${prefix}/reload`;
  const messageSocketUrl = new URL(serverUrl);
  messageSocketUrl.protocol = serverUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  messageSocketUrl.pathname = `${prefix}/message`;
  return {
    serverUrl,
    reloadUrl: reloadUrl.toString(),
    messageSocketUrl: messageSocketUrl.toString(),
  };
}

/** The `open` flags that point an app at this dev server; only a bundle URL carries https or a mount. */
export function metroOpenFlags(serverUrl: URL, bundleUrl: string | undefined): string {
  if (bundleUrl && (serverUrl.protocol === 'https:' || serverUrl.pathname !== '/')) {
    return `--bundle-url "${Object.assign(new URL(bundleUrl), { host: serverUrl.host })}"`;
  }
  const port = `--metro-port ${serverUrl.port || 80}`;
  if (['localhost', '127.0.0.1', '[::1]'].includes(serverUrl.hostname)) return port;
  return `--metro-host ${serverUrl.hostname} ${port}`;
}
