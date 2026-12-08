import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  appLogRedactionPatterns,
  redactAppLogText,
} from '@agent-device/host-kit/app-log-redaction';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  NETWORK_CAPTURE_HEARTBEAT_MS,
  type NetworkCaptureEndReason,
  type SessionNetworkCaptureControl,
  type SessionNetworkCaptureData,
} from '@agent-device/contracts/session-network-capture';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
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
  networkCapturePaths,
  readNetworkCaptureControl,
  readNetworkCaptureData,
  writeNetworkCaptureFile,
  type NetworkCapturePaths,
} from './network-capture-state.ts';

/** How long a capture looks for a runtime that never showed up before it gives up and leaves. */
const SEARCH_TIMEOUT_MS = 60_000;
/**
 * A backstop for a session whose end never removed the control record, such as a daemon crash: the
 * worker exits after this long without network activity.
 */
const INACTIVITY_TIMEOUT_MS = 60 * 60_000;
const WRITE_DEBOUNCE_MS = 100;

export type NetworkCaptureWorkerInput = {
  sessionStateDir: string;
  token: string;
  host: HostEnvironment;
};

class CaptureSuperseded extends Error {}

type CaptureRun = {
  control: SessionNetworkCaptureControl;
  data: SessionNetworkCaptureData;
  log: NetworkRequestLog;
  /** Writes the data file while the control record still names this run; throws otherwise. */
  publish: () => void;
  removeData: () => void;
  lastActivity: number;
};

/**
 * Holds the CDP `Network` domain enabled on the session app's React Native runtime and publishes
 * what it reports. React Native records nothing while no debugger has `Network` enabled, so only a
 * connection held from before a request can show it. The worker reconnects after an app relaunch.
 * It never writes the control record: it exits, removing its data file, once the control record is
 * missing (the session ended) or names another run (a new start), when its runtime never appears,
 * or after the inactivity backstop.
 */
export async function runNetworkCaptureWorker(input: NetworkCaptureWorkerInput): Promise<void> {
  const paths = networkCapturePaths(input.sessionStateDir);
  const control = readNetworkCaptureControl(paths);
  if (!control || control.token !== input.token) return;
  const patterns = appLogRedactionPatterns(input.host.env);
  const log = new NetworkRequestLog((text) => redactAppLogText(text, patterns));
  const run = createRun(paths, control, log);
  try {
    run.publish();
    await captureUntilDone(run);
  } catch (error) {
    if (!(error instanceof CaptureSuperseded)) throw error;
    run.removeData();
  }
}

function createRun(
  paths: NetworkCapturePaths,
  control: SessionNetworkCaptureControl,
  log: NetworkRequestLog,
): CaptureRun {
  const data: SessionNetworkCaptureData = {
    version: 1,
    token: control.token,
    heartbeatAt: Date.now(),
    state: 'searching',
    requests: [],
    dropped: 0,
  };
  return {
    control,
    data,
    log,
    lastActivity: Date.now(),
    removeData: () => {
      if (readNetworkCaptureData(paths)?.token === control.token) {
        fs.rmSync(paths.data, { force: true });
      }
    },
    publish: () => {
      if (readNetworkCaptureControl(paths)?.token !== control.token) throw new CaptureSuperseded();
      // A session end between that check and this write leaves a data file with no control record;
      // readers ignore it, and the next heartbeat removes it.
      writeNetworkCaptureFile(paths.data, {
        ...data,
        heartbeatAt: Date.now(),
        requests: log.list(),
        dropped: log.dropped,
      });
    },
  };
}

async function captureUntilDone(run: CaptureRun): Promise<void> {
  const { data: record } = run;
  while (Date.now() - run.lastActivity <= INACTIVITY_TIMEOUT_MS) {
    const attempt = await attachOnce(run);
    if (attempt.kind === 'refused') {
      record.state = 'unavailable';
      record.reason = attempt.reason;
      run.publish();
      return;
    }
    if (
      attempt.kind === 'not-found' &&
      record.capturingSince === undefined &&
      Date.now() - run.control.startedAt > SEARCH_TIMEOUT_MS
    ) {
      // No React Native runtime for this app, such as a native app opened while a dev server runs:
      // the worker leaves only the inert control record, which the session end removes.
      run.removeData();
      return;
    }
    record.state = 'searching';
    run.publish();
    await delay(NETWORK_CAPTURE_HEARTBEAT_MS);
  }
}

type AttachOutcome =
  | { kind: 'ended' }
  | { kind: 'not-found' }
  | { kind: 'refused'; reason: NetworkCaptureEndReason };

async function attachOnce(run: CaptureRun): Promise<AttachOutcome> {
  const serverUrl = new URL(run.control.serverUrl);
  let targets;
  try {
    targets = await listMetroInspectorTargets(serverUrl);
  } catch {
    // The dev server restarts or moves away; keep looking at the address the session uses.
    return { kind: 'not-found' };
  }
  const target = selectSessionRuntime(targets, run.control);
  if (!target) return { kind: 'not-found' };
  if (target.reactNative?.capabilities?.supportsMultipleDebuggers !== true) {
    return { kind: 'refused', reason: 'single-debugger' };
  }
  let session: InspectorSession;
  try {
    session = await InspectorSession.connect(debuggerUrlOn(serverUrl, target));
  } catch {
    return { kind: 'not-found' };
  }
  try {
    return await captureOn(session, run);
  } finally {
    session.close();
  }
}

async function captureOn(session: InspectorSession, run: CaptureRun): Promise<AttachOutcome> {
  const publisher = new DebouncedPublisher(run, session);
  forwardNetworkEvents(session, run, publisher);
  const refusal = await enableNetwork(session, publisher);
  if (refusal) return refusal;
  run.data.state = 'capturing';
  run.data.reason = undefined;
  run.data.capturingSince ??= Date.now();
  run.lastActivity = Date.now();
  try {
    await holdCapture(session, run, publisher);
  } finally {
    publisher.cancel();
  }
  return { kind: 'ended' };
}

/**
 * Coalesces event-driven publishes. A failed publish (supersession or a write error) closes the
 * session and is rethrown by `rethrowFailure` from the capture loop.
 */
class DebouncedPublisher {
  #pending: NodeJS.Timeout | undefined;
  #failure: { error: unknown } | undefined;
  readonly #run: CaptureRun;
  readonly #session: InspectorSession;

  constructor(run: CaptureRun, session: InspectorSession) {
    this.#run = run;
    this.#session = session;
  }

  schedule(): void {
    this.#pending ??= setTimeout(() => {
      this.#pending = undefined;
      try {
        this.#run.publish();
      } catch (error) {
        this.#failure ??= { error };
        this.#session.close();
      }
    }, WRITE_DEBOUNCE_MS);
  }

  rethrowFailure(): void {
    if (this.#failure) throw this.#failure.error;
  }

  cancel(): void {
    if (this.#pending) clearTimeout(this.#pending);
  }
}

function forwardNetworkEvents(
  session: InspectorSession,
  run: CaptureRun,
  publisher: DebouncedPublisher,
): void {
  session.onEvent((event) => {
    if (!event.method.startsWith('Network.')) return;
    run.lastActivity = Date.now();
    const finished = run.log.apply(event);
    publisher.schedule();
    if (finished !== undefined) void fetchBody(session, run, publisher, finished);
  });
}

async function fetchBody(
  session: InspectorSession,
  run: CaptureRun,
  publisher: DebouncedPublisher,
  requestId: string,
): Promise<void> {
  try {
    run.log.attachBody(requestId, await session.send('Network.getResponseBody', { requestId }));
    publisher.schedule();
  } catch {}
}

/** Only the runtime's own refusal is final; a dropped or slow connection retries the attach. */
async function enableNetwork(
  session: InspectorSession,
  publisher: DebouncedPublisher,
): Promise<AttachOutcome | undefined> {
  try {
    await session.send('Network.enable');
    return undefined;
  } catch (error) {
    publisher.rethrowFailure();
    return error instanceof InspectorProtocolError
      ? { kind: 'refused', reason: 'network-domain-unavailable' }
      : { kind: 'ended' };
  }
}

/** Publishes a heartbeat until the runtime disconnects or the inactivity backstop passes. */
async function holdCapture(
  session: InspectorSession,
  run: CaptureRun,
  publisher: DebouncedPublisher,
): Promise<void> {
  let open = true;
  void session.closed.then(() => {
    open = false;
  });
  run.publish();
  while (open && Date.now() - run.lastActivity <= INACTIVITY_TIMEOUT_MS) {
    await settleWithin(() => session.closed, NETWORK_CAPTURE_HEARTBEAT_MS);
    publisher.rethrowFailure();
    if (open) run.publish();
  }
  publisher.rethrowFailure();
}

/**
 * The session app's runtime. The dev server names an iOS device by the name the session device
 * has, so that name tells apart one app running on several devices; where the dev server names the
 * device otherwise, the app id alone has to be unique.
 */
export function selectSessionRuntime(
  targets: MetroInspectorTarget[],
  record: Pick<SessionNetworkCaptureControl, 'appId' | 'deviceName'>,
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
