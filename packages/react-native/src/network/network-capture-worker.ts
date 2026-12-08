import { setTimeout as delay } from 'node:timers/promises';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  readMetroSessionAppTarget,
  readMetroSessionRuntime,
  type MetroSessionScope,
} from '../metro/metro-session-hints.ts';
import { resolveMetroReloadServerUrl } from '../metro/metro-dev-server-discovery.ts';
import { resolveMetroServerUrl } from '../metro/metro-reload-endpoints.ts';
import {
  debuggerUrlOn,
  InspectorProtocolError,
  InspectorSession,
  listMetroInspectorTargets,
  selectReactNativeTarget,
  type MetroInspectorTarget,
} from '../react-devtools/metro-inspector.ts';
import { NetworkRequestLog } from './cdp-network-log.ts';
import {
  CAPTURE_HEARTBEAT_MS,
  NETWORK_CAPTURE_REASONS,
  readNetworkCaptureLastRead,
  readNetworkCaptureRecord,
  writeNetworkCaptureRecord,
  type NetworkCaptureReason,
  type NetworkCaptureRecord,
} from './network-capture-state.ts';

/** How long a capture looks for a runtime that never showed up before it gives up. */
const SEARCH_TIMEOUT_MS = 60_000;
/** A capture nobody read for this long ends; the next dump or open starts a new one. */
const IDLE_TIMEOUT_MS = 60 * 60_000;
const WRITE_DEBOUNCE_MS = 100;

export type NetworkCaptureWorkerInput = {
  scope: MetroSessionScope;
  token: string;
  host: HostEnvironment;
};

class CaptureSuperseded extends Error {}

/**
 * Holds the CDP `Network` domain enabled on the session app's React Native runtime and publishes
 * what it reports. React Native records nothing while no debugger has `Network` enabled, so only a
 * connection held from before a request can show it. The worker reconnects after an app relaunch
 * and exits when a stop or a new start replaces its record, when its runtime never appears, or
 * when nobody reads the capture for a long time.
 */
export async function runNetworkCaptureWorker(input: NetworkCaptureWorkerInput): Promise<void> {
  const initial = readNetworkCaptureRecord(input.scope);
  if (!initial || initial.token !== input.token) return;
  const record: NetworkCaptureRecord = { ...initial, pid: process.pid };
  const log = new NetworkRequestLog(record.requests, record.dropped);
  const publish = (): void => {
    const current = readNetworkCaptureRecord(input.scope);
    if (!current || current.token !== input.token) throw new CaptureSuperseded();
    writeNetworkCaptureRecord(input.scope, {
      ...record,
      heartbeatAt: Date.now(),
      requests: log.list(),
      dropped: log.dropped,
    });
  };
  try {
    publish();
    await captureUntilDone(input, record, log, publish);
  } catch (error) {
    if (!(error instanceof CaptureSuperseded)) throw error;
  }
}

async function captureUntilDone(
  input: NetworkCaptureWorkerInput,
  record: NetworkCaptureRecord,
  log: NetworkRequestLog,
  publish: () => void,
): Promise<void> {
  const devServer = { url: undefined as URL | undefined };
  while (!isIdle(input.scope, record)) {
    const attempt = await attachOnce(input, devServer, record, log, publish);
    if (attempt.kind === 'refused') {
      record.state = 'unavailable';
      record.reason = attempt.reason;
      publish();
      return;
    }
    if (attempt.kind === 'not-found') {
      record.reason = attempt.reason;
      if (
        record.capturingSince === undefined &&
        Date.now() - record.startedAt > SEARCH_TIMEOUT_MS
      ) {
        record.state = 'unavailable';
        publish();
        return;
      }
    }
    record.state = 'searching';
    publish();
    await delay(CAPTURE_HEARTBEAT_MS);
  }
}

type AttachOutcome =
  | { kind: 'ended' }
  | { kind: 'not-found'; reason: NetworkCaptureReason }
  | { kind: 'refused'; reason: NetworkCaptureReason };

/**
 * The session's dev server: its binding, else the address the app reports, else the default
 * address. It never sweeps this machine's listening ports: `open` starts a capture for every app,
 * and a sweep would send HTTP to ports that other tools own, such as the forwarded socket of the
 * Android snapshot helper. The default address is safe to read, because the capture attaches only
 * to a runtime with the session app's id.
 */
async function resolveDevServer(input: NetworkCaptureWorkerInput): Promise<URL> {
  const options = { ...input.scope, host: input.host };
  const target = {
    runtime: readMetroSessionRuntime(options),
    app: readMetroSessionAppTarget(options),
    host: input.host,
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

async function attachOnce(
  input: NetworkCaptureWorkerInput,
  devServer: { url: URL | undefined },
  record: NetworkCaptureRecord,
  log: NetworkRequestLog,
  publish: () => void,
): Promise<AttachOutcome> {
  devServer.url ??= await resolveDevServer(input);
  const serverUrl = devServer.url;
  let targets;
  try {
    targets = await listMetroInspectorTargets(serverUrl);
  } catch {
    // An app opened with no dev server answering is not a development build, so that answer is
    // final. After an attach, the server went away or moved; look it up again on the next attempt.
    if (record.capturingSince === undefined) {
      return { kind: 'refused', reason: NETWORK_CAPTURE_REASONS.devServerUnresolved.reason };
    }
    devServer.url = undefined;
    return { kind: 'not-found', reason: NETWORK_CAPTURE_REASONS.noRuntime.reason };
  }
  const target = selectSessionRuntime(targets, record);
  if (!target) return { kind: 'not-found', reason: NETWORK_CAPTURE_REASONS.noRuntime.reason };
  if (target.reactNative?.capabilities?.supportsMultipleDebuggers !== true) {
    return { kind: 'refused', reason: NETWORK_CAPTURE_REASONS.singleDebugger.reason };
  }
  let session: InspectorSession;
  try {
    session = await InspectorSession.connect(debuggerUrlOn(serverUrl, target));
  } catch {
    return { kind: 'not-found', reason: NETWORK_CAPTURE_REASONS.noRuntime.reason };
  }
  try {
    return await captureOn(session, serverUrl, record, log, input.scope, publish);
  } finally {
    session.close();
  }
}

async function captureOn(
  session: InspectorSession,
  serverUrl: URL,
  record: NetworkCaptureRecord,
  log: NetworkRequestLog,
  scope: MetroSessionScope,
  publish: () => void,
): Promise<AttachOutcome> {
  let pendingWrite: NodeJS.Timeout | undefined;
  // A failed debounced publish (supersession or a write error) ends this attach and is rethrown.
  let publishFailure: unknown;
  const schedulePublish = (): void => {
    pendingWrite ??= setTimeout(() => {
      pendingWrite = undefined;
      try {
        publish();
      } catch (error) {
        publishFailure ??= error;
        session.close();
      }
    }, WRITE_DEBOUNCE_MS);
  };
  session.onEvent((event) => {
    if (!event.method.startsWith('Network.')) return;
    const finished = log.apply(event);
    schedulePublish();
    if (finished === undefined) return;
    session
      .send('Network.getResponseBody', { requestId: finished })
      .then((result) => {
        log.attachBody(finished, result);
        schedulePublish();
      })
      .catch(() => {});
  });
  try {
    await session.send('Network.enable');
  } catch (error) {
    if (publishFailure !== undefined) throw publishFailure;
    // Only the runtime's own refusal is final; a dropped or slow connection retries the attach.
    if (error instanceof InspectorProtocolError) {
      return { kind: 'refused', reason: NETWORK_CAPTURE_REASONS.networkDomainUnavailable.reason };
    }
    return { kind: 'ended' };
  }
  record.state = 'capturing';
  record.reason = undefined;
  record.serverUrl = serverUrl.toString();
  record.capturingSince ??= Date.now();
  let open = true;
  void session.closed.then(() => {
    open = false;
  });
  try {
    publish();
    while (open && !isIdle(scope, record)) {
      await settleWithin(() => session.closed, CAPTURE_HEARTBEAT_MS);
      if (publishFailure !== undefined) throw publishFailure;
      if (open) publish();
    }
  } finally {
    if (pendingWrite) clearTimeout(pendingWrite);
  }
  if (publishFailure !== undefined) throw publishFailure;
  return { kind: 'ended' };
}

/**
 * The session app's runtime. The dev server names an iOS device by the name the session device
 * has, so that name tells apart one app running on several devices; where the dev server names the
 * device otherwise, the app id alone has to be unique.
 */
export function selectSessionRuntime(
  targets: MetroInspectorTarget[],
  record: Pick<NetworkCaptureRecord, 'appId' | 'deviceName'>,
): MetroInspectorTarget | undefined {
  const filters = record.deviceName
    ? [{ appId: record.appId, device: record.deviceName }, { appId: record.appId }]
    : [{ appId: record.appId }];
  for (const filter of filters) {
    try {
      return selectReactNativeTarget(targets, filter);
    } catch {}
  }
  return undefined;
}

function isIdle(scope: MetroSessionScope, record: NetworkCaptureRecord): boolean {
  const lastRead = readNetworkCaptureLastRead(scope) ?? 0;
  return Date.now() - Math.max(record.startedAt, lastRead) > IDLE_TIMEOUT_MS;
}
