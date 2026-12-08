import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { runCmdDetached } from '@agent-device/host-kit/command';
import {
  isSessionNetworkCaptureLive,
  NETWORK_CAPTURE_STALE_MS,
} from '@agent-device/contracts/session-network-capture';
import { appLogRedactionPatterns } from '@agent-device/host-kit/app-log-redaction';
import { detachedEntryArgs, resolveDetachedEntryModulePath } from '../detached-entry.ts';
import { resolveMetroReloadServerUrl } from '../metro/metro-dev-server-discovery.ts';
import { resolveMetroServerUrl } from '../metro/metro-reload-endpoints.ts';
import {
  readMetroSessionAppTarget,
  readMetroSessionRuntime,
  type MetroSessionOptions,
} from '../metro/metro-session-hints.ts';
import {
  listMetroInspectorTargets,
  type MetroInspectorTarget,
} from '../react-devtools/metro-inspector.ts';
import {
  networkCapturePaths,
  readNetworkCaptureControl,
  readNetworkCaptureData,
  writeNetworkCaptureFile,
  type NetworkCapturePaths,
} from './network-capture-state.ts';

const CAPTURE_ENTRYPOINT = 'react-native-network-capture';
/** One short read: a native open must not wait on a dev server that does not answer. */
const DEV_SERVER_PROBE_TIMEOUT_MS = 500;

export type StartNetworkCaptureInput = {
  /** The daemon session's state dir, as `open` reported it; the daemon removes the record there. */
  sessionStateDir: string;
  appId: string;
  /** The session device's name, which the dev server reports for an iOS runtime. */
  deviceName?: string;
  /** The client's Metro session record, which names the dev server the app uses. */
  metro: MetroSessionOptions;
};

export type NetworkCaptureDeps = {
  listTargets?: (serverUrl: URL) => Promise<MetroInspectorTarget[]>;
  spawn?: (sessionStateDir: string, token: string, metro: MetroSessionOptions) => void;
};

/**
 * Starts holding the CDP `Network` domain on the session app's React Native runtime, in a detached
 * worker. React Native records requests only while a debugger has `Network` enabled, so `open`
 * starts this before the agent drives the app. Nothing starts unless the session's dev server
 * answers and the redaction patterns compile, and a live capture of the same app on the same dev
 * server is kept.
 */
export async function startReactNativeNetworkCapture(
  input: StartNetworkCaptureInput,
  deps: NetworkCaptureDeps = {},
): Promise<void> {
  try {
    // The worker redacts with these patterns; a pattern that does not compile starts nothing.
    appLogRedactionPatterns(input.metro.host.env);
    const paths = networkCapturePaths(input.sessionStateDir);
    const serverUrl = await resolveDevServer(input.metro);
    if (isCapturingApp(paths, input.appId, serverUrl)) return;
    const listTargets =
      deps.listTargets ??
      ((url: URL) => listMetroInspectorTargets(url, DEV_SERVER_PROBE_TIMEOUT_MS));
    await listTargets(serverUrl);
    const token = randomUUID();
    const now = Date.now();
    // A worker of an earlier start sees the new token and exits.
    writeNetworkCaptureFile(paths.control, {
      version: 1,
      token,
      appId: input.appId,
      ...(input.deviceName ? { deviceName: input.deviceName } : {}),
      serverUrl: serverUrl.toString(),
      startedAt: now,
    });
    try {
      (deps.spawn ?? spawnCaptureWorker)(input.sessionStateDir, token, input.metro);
    } catch {
      fs.rmSync(paths.control, { force: true });
    }
  } catch {}
}

/** A worker for this app and dev server runs, or was started too recently to have published. */
function isCapturingApp(paths: NetworkCapturePaths, appId: string, serverUrl: URL): boolean {
  const control = readNetworkCaptureControl(paths);
  if (!control || control.appId !== appId || control.serverUrl !== serverUrl.toString()) {
    return false;
  }
  const data = readNetworkCaptureData(paths);
  if (!data || data.token !== control.token) {
    return Date.now() - control.startedAt <= NETWORK_CAPTURE_STALE_MS;
  }
  return isSessionNetworkCaptureLive(data) && data.state !== 'unavailable';
}

/**
 * The session's dev server: its binding, else the address the app reports, else the default
 * address. It never sweeps this machine's listening ports, which other tools own, such as the
 * forwarded socket of the Android snapshot helper. The worker attaches only to a runtime with the
 * session app's id, so the default address is safe to read.
 */
async function resolveDevServer(metro: MetroSessionOptions): Promise<URL> {
  const target = {
    runtime: readMetroSessionRuntime(metro),
    app: readMetroSessionAppTarget(metro),
    host: metro.host,
  };
  try {
    const resolved = await resolveMetroReloadServerUrl({
      ...target,
      probe: { listListeningSockets: async () => [] },
    });
    return resolved.serverUrl;
  } catch {
    return resolveMetroServerUrl(target);
  }
}

function spawnCaptureWorker(
  sessionStateDir: string,
  token: string,
  metro: MetroSessionOptions,
): void {
  const modulePath = resolveDetachedEntryModulePath(import.meta.url, CAPTURE_ENTRYPOINT);
  if (!modulePath) {
    throw new Error('React Native network capture entrypoint not found. Rebuild the package.');
  }
  runCmdDetached(process.execPath, detachedEntryArgs(modulePath, [sessionStateDir, token]), {
    cwd: metro.host.cwd,
    env: { ...metro.host.env },
  });
}
