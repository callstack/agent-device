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
  type SessionNetworkCapture,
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
import { readNetworkCaptureRecord, writeNetworkCaptureRecord } from './network-capture-state.ts';

/** How long a capture looks for a runtime that never showed up before it gives up and leaves. */
const SEARCH_TIMEOUT_MS = 60_000;
/**
 * A backstop for a session whose end never removed the record, such as after a daemon crash: the
 * worker exits after this long without network activity.
 */
const INACTIVITY_TIMEOUT_MS = 60 * 60_000;
const WRITE_DEBOUNCE_MS = 100;

export type NetworkCaptureWorkerInput = {
  capturePath: string;
  token: string;
  host: HostEnvironment;
};

class CaptureSuperseded extends Error {}

type CaptureRun = {
  record: SessionNetworkCapture;
  log: NetworkRequestLog;
  publish: () => void;
  remove: () => void;
  lastActivity: number;
};

/**
 * Holds the CDP `Network` domain enabled on the session app's React Native runtime and publishes
 * what it reports. React Native records nothing while no debugger has `Network` enabled, so only a
 * connection held from before a request can show it. The worker reconnects after an app relaunch
 * and exits when its record is removed (the session ended) or replaced (a new start), when its
 * runtime never appears, or after the inactivity backstop.
 */
export async function runNetworkCaptureWorker(input: NetworkCaptureWorkerInput): Promise<void> {
  const initial = readNetworkCaptureRecord(input.capturePath);
  if (!initial || initial.token !== input.token) return;
  const patterns = appLogRedactionPatterns(input.host.env);
  const log = new NetworkRequestLog((text) => redactAppLogText(text, patterns));
  const record: SessionNetworkCapture = { ...initial };
  const run: CaptureRun = {
    record,
    log,
    lastActivity: Date.now(),
    remove: () => {
      if (readNetworkCaptureRecord(input.capturePath)?.token === input.token) {
        fs.rmSync(input.capturePath, { force: true });
      }
    },
    publish: () => {
      const current = readNetworkCaptureRecord(input.capturePath);
      if (!current || current.token !== input.token) throw new CaptureSuperseded();
      writeNetworkCaptureRecord(input.capturePath, {
        ...record,
        heartbeatAt: Date.now(),
        requests: log.list(),
        dropped: log.dropped,
      });
    },
  };
  try {
    run.publish();
    await captureUntilDone(run);
  } catch (error) {
    if (!(error instanceof CaptureSuperseded)) throw error;
  }
}

async function captureUntilDone(run: CaptureRun): Promise<void> {
  const { record } = run;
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
      Date.now() - record.startedAt > SEARCH_TIMEOUT_MS
    ) {
      // No React Native runtime for this app, such as a native app opened while a dev server runs:
      // the session keeps no trace of the capture.
      run.remove();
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
  const serverUrl = new URL(run.record.serverUrl);
  let targets;
  try {
    targets = await listMetroInspectorTargets(serverUrl);
  } catch {
    // The dev server restarts or moves away; keep looking at the address the session uses.
    return { kind: 'not-found' };
  }
  const target = selectSessionRuntime(targets, run.record);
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
  const { record, log } = run;
  let pendingWrite: NodeJS.Timeout | undefined;
  // A failed debounced publish (supersession or a write error) ends this attach and is rethrown.
  let publishFailure: unknown;
  const schedulePublish = (): void => {
    pendingWrite ??= setTimeout(() => {
      pendingWrite = undefined;
      try {
        run.publish();
      } catch (error) {
        publishFailure ??= error;
        session.close();
      }
    }, WRITE_DEBOUNCE_MS);
  };
  session.onEvent((event) => {
    if (!event.method.startsWith('Network.')) return;
    run.lastActivity = Date.now();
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
      return { kind: 'refused', reason: 'network-domain-unavailable' };
    }
    return { kind: 'ended' };
  }
  record.state = 'capturing';
  record.reason = undefined;
  record.capturingSince ??= Date.now();
  run.lastActivity = Date.now();
  let open = true;
  void session.closed.then(() => {
    open = false;
  });
  try {
    run.publish();
    while (open && Date.now() - run.lastActivity <= INACTIVITY_TIMEOUT_MS) {
      await settleWithin(() => session.closed, NETWORK_CAPTURE_HEARTBEAT_MS);
      if (publishFailure !== undefined) throw publishFailure;
      if (open) run.publish();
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
  record: Pick<SessionNetworkCapture, 'appId' | 'deviceName'>,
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
