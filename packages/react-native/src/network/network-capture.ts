import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { runCmdDetached } from '@agent-device/host-kit/command';
import { resolveSessionNetworkCapturePath } from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  isSessionNetworkCaptureLive,
  type SessionNetworkCapture,
} from '@agent-device/contracts/session-network-capture';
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
  networkCaptureLogPath,
  readNetworkCaptureRecord,
  writeNetworkCaptureRecord,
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
  spawn?: (capturePath: string, token: string, metro: MetroSessionOptions) => void;
};

/**
 * Starts holding the CDP `Network` domain on the session app's React Native runtime, in a detached
 * worker. React Native records requests only while a debugger has `Network` enabled, so `open`
 * starts this before the agent drives the app. Nothing starts unless the session's dev server
 * answers, and a live capture of the same app is kept.
 */
export async function startReactNativeNetworkCapture(
  input: StartNetworkCaptureInput,
  deps: NetworkCaptureDeps = {},
): Promise<void> {
  try {
    const capturePath = resolveSessionNetworkCapturePath(input.sessionStateDir);
    const current = readNetworkCaptureRecord(capturePath);
    if (
      current &&
      isSessionNetworkCaptureLive(current) &&
      current.appId === input.appId &&
      current.state !== 'unavailable'
    ) {
      return;
    }
    const serverUrl = await resolveDevServer(input.metro);
    const listTargets =
      deps.listTargets ??
      ((url: URL) => listMetroInspectorTargets(url, DEV_SERVER_PROBE_TIMEOUT_MS));
    await listTargets(serverUrl);
    const token = randomUUID();
    const now = Date.now();
    const record: SessionNetworkCapture = {
      version: 1,
      token,
      appId: input.appId,
      ...(input.deviceName ? { deviceName: input.deviceName } : {}),
      serverUrl: serverUrl.toString(),
      startedAt: now,
      heartbeatAt: now,
      state: 'searching',
      requests: [],
      dropped: 0,
    };
    // A worker of an earlier start sees the new token and exits.
    writeNetworkCaptureRecord(capturePath, record);
    try {
      (deps.spawn ?? spawnCaptureWorker)(capturePath, token, input.metro);
    } catch {
      fs.rmSync(capturePath, { force: true });
    }
  } catch {}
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

function spawnCaptureWorker(capturePath: string, token: string, metro: MetroSessionOptions): void {
  const modulePath = resolveDetachedEntryModulePath(import.meta.url, CAPTURE_ENTRYPOINT);
  if (!modulePath) {
    throw new Error('React Native network capture entrypoint not found. Rebuild the package.');
  }
  const logFd = fs.openSync(networkCaptureLogPath(capturePath), 'a');
  try {
    runCmdDetached(process.execPath, detachedEntryArgs(modulePath, [capturePath, token]), {
      cwd: metro.host.cwd,
      env: { ...metro.host.env },
      stdio: ['ignore', logFd, logFd],
    });
  } finally {
    fs.closeSync(logFd);
  }
}
