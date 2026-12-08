import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runCmdDetached } from '@agent-device/host-kit/command';
import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import {
  resolveMetroSessionScope,
  type MetroSessionOptions,
  type MetroSessionScope,
} from '../metro/metro-session-hints.ts';
import {
  CAPTURE_MAX_REQUESTS,
  NETWORK_MAX_PAYLOAD_CHARS,
  networkDumpEntries,
  type ReactNativeNetworkEntry,
} from './cdp-network-log.ts';
import {
  isNetworkCaptureLive,
  markNetworkCaptureRead,
  NETWORK_CAPTURE_REASONS,
  networkCaptureLogPath,
  readNetworkCaptureRecord,
  removeNetworkCaptureRecord,
  writeNetworkCaptureRecord,
  type NetworkCaptureReason,
  type NetworkCaptureRecord,
} from './network-capture-state.ts';

const CAPTURE_ENTRYPOINT = 'react-native-network-capture';
/** How long a dump waits for a capture it just started to attach before it answers. */
const START_WAIT_MS = 3_000;
const START_POLL_MS = 100;

const REACT_NATIVE_NETWORK_BACKEND = 'react-native-devtools';

/** `network dump` data from the React Native capture, in the provider-backed shape. */
export type ReactNativeNetworkDump = {
  entries: ReactNativeNetworkEntry[];
  active: true;
  state: 'active';
  backend: typeof REACT_NATIVE_NETWORK_BACKEND;
  include: NetworkIncludeMode;
  matchedLines: number;
  scannedLines: number;
  limits: { maxEntries: number; maxPayloadChars: number };
  notes: string[];
};

/** The app a capture attaches to, and the name of the device it runs on. */
export type CaptureApp = Pick<NetworkCaptureRecord, 'appId' | 'deviceName'>;

/** What the React Native capture can say about a session's network traffic. */
export type ReactNativeNetworkRead =
  | { kind: 'dump'; dump: ReactNativeNetworkDump }
  | { kind: 'unavailable'; reason: NetworkCaptureReason; note: string }
  | { kind: 'none' };

/**
 * Starts holding the CDP `Network` domain on the session app's React Native runtime, in a detached
 * worker, unless a live capture for the same app already runs. React Native records requests only
 * while a debugger has `Network` enabled, so `open` starts this before the agent drives the app.
 */
export function startReactNativeNetworkCapture(
  options: MetroSessionOptions,
  app: CaptureApp,
): void {
  try {
    const scope = resolveMetroSessionScope(options);
    const current = readNetworkCaptureRecord(scope);
    if (current && isNetworkCaptureLive(current)) {
      if (current.appId === app.appId && current.state !== 'unavailable') return;
      stopWorker(current);
    }
    spawnCaptureWorker(scope, app, options);
  } catch {}
}

export function stopReactNativeNetworkCapture(options: MetroSessionOptions): void {
  try {
    const scope = resolveMetroSessionScope(options);
    const current = readNetworkCaptureRecord(scope);
    if (current && isNetworkCaptureLive(current)) stopWorker(current);
    removeNetworkCaptureRecord(scope);
  } catch {}
}

/**
 * Reads the session's React Native capture for `network dump`. `none` means this session has no
 * React Native capture, and the caller keeps the app-log reader. A capture whose worker is gone
 * restarts, and the answer says that earlier requests were not recorded.
 */
export async function readReactNativeNetwork(
  options: MetroSessionOptions,
  request: { limit: number; include: NetworkIncludeMode },
): Promise<ReactNativeNetworkRead> {
  let scope: MetroSessionScope;
  try {
    scope = resolveMetroSessionScope(options);
  } catch {
    return { kind: 'none' };
  }
  let record = readNetworkCaptureRecord(scope);
  if (!record) return { kind: 'none' };
  let restarted = false;
  // Only a capture that attached once found a React Native runtime; any other outcome stays until
  // the next open, so a dump of a native app never waits for a runtime that is not there.
  const attachedBefore = record.capturingSince !== undefined && record.state !== 'unavailable';
  if (attachedBefore && !isNetworkCaptureLive(record)) {
    try {
      spawnCaptureWorker(scope, record, options);
    } catch {
      return { kind: 'none' };
    }
    record = await waitForAttach(scope);
    restarted = true;
  }
  if (!record) return { kind: 'none' };
  if (record.state === 'unavailable' && record.reason) {
    const note = unavailableNote(record.reason);
    return note ? { kind: 'unavailable', reason: record.reason, note } : { kind: 'none' };
  }
  if (record.capturingSince === undefined) return { kind: 'none' };
  markNetworkCaptureRead(scope);
  return { kind: 'dump', dump: toDump(record, request, restarted) };
}

function toDump(
  record: NetworkCaptureRecord,
  request: { limit: number; include: NetworkIncludeMode },
  restarted: boolean,
): ReactNativeNetworkDump {
  const entries = networkDumpEntries(record.requests, request);
  const since = new Date(record.capturingSince ?? record.startedAt).toISOString();
  const notes = [
    `Requests come from the app's React Native runtime through the dev server debugger, recorded since ${since}. Requests sent before then were not recorded.`,
  ];
  if (restarted) {
    notes.push(
      'The capture started just now. Repeat the action that sends the request, then run network dump again.',
    );
  } else if (record.state === 'searching') {
    notes.push(
      'The app runtime is disconnected (app relaunch or closed). The capture reconnects when the app runs again.',
    );
  }
  if (record.dropped > 0) {
    notes.push(
      `${record.dropped} older requests were dropped; the capture keeps the newest ${CAPTURE_MAX_REQUESTS}.`,
    );
  }
  if (request.include === 'headers' || request.include === 'all') {
    notes.push(
      'Request headers list what the app set. The native HTTP stack adds others, such as User-Agent, after that.',
    );
  }
  return {
    entries,
    active: true,
    state: 'active',
    backend: REACT_NATIVE_NETWORK_BACKEND,
    include: request.include,
    matchedLines: entries.length,
    scannedLines: record.requests.length,
    limits: { maxEntries: request.limit, maxPayloadChars: NETWORK_MAX_PAYLOAD_CHARS },
    notes,
  };
}

/**
 * The note for a React Native runtime the capture found but cannot use. A capture that found no
 * runtime says nothing: the app may not be a React Native development build at all.
 */
function unavailableNote(reason: NetworkCaptureReason): string | undefined {
  switch (reason) {
    case NETWORK_CAPTURE_REASONS.singleDebugger.reason:
      return "The app's React Native runtime accepts one debugger connection at a time, so network dump does not hold one. React Native 0.83 or newer shows the app's own requests here.";
    case NETWORK_CAPTURE_REASONS.networkDomainUnavailable.reason:
      return "The app's React Native runtime has no network inspection. React Native 0.83 or newer shows the app's own requests here.";
    default:
      return undefined;
  }
}

async function waitForAttach(scope: MetroSessionScope): Promise<NetworkCaptureRecord | undefined> {
  const deadline = Date.now() + START_WAIT_MS;
  let record = readNetworkCaptureRecord(scope);
  while (Date.now() < deadline && record?.state === 'searching' && record.reason === undefined) {
    await delay(START_POLL_MS);
    record = readNetworkCaptureRecord(scope);
  }
  return record;
}

function spawnCaptureWorker(
  scope: MetroSessionScope,
  app: CaptureApp,
  options: MetroSessionOptions,
): void {
  const modulePath = resolveCaptureEntryModulePath();
  const token = randomUUID();
  const now = Date.now();
  writeNetworkCaptureRecord(scope, {
    version: 1,
    token,
    session: scope.session,
    appId: app.appId,
    ...(app.deviceName ? { deviceName: app.deviceName } : {}),
    startedAt: now,
    heartbeatAt: now,
    state: 'searching',
    requests: [],
    dropped: 0,
  });
  const execArgs = modulePath.endsWith('.ts') ? ['--experimental-strip-types'] : [];
  const logPath = networkCaptureLogPath(scope);
  const logFd = fs.openSync(logPath, 'a');
  try {
    runCmdDetached(
      process.execPath,
      [...execArgs, modulePath, scope.stateDir, scope.session, token],
      {
        cwd: options.host.cwd,
        env: { ...options.host.env },
        stdio: ['ignore', logFd, logFd],
      },
    );
  } finally {
    fs.closeSync(logFd);
  }
}

function stopWorker(record: NetworkCaptureRecord): void {
  if (record.pid === undefined) return;
  try {
    process.kill(record.pid, 'SIGTERM');
  } catch {}
}

function resolveCaptureEntryModulePath(): string {
  const currentModulePath = fileURLToPath(import.meta.url);
  const extension = path.extname(currentModulePath) || '.js';
  const directory = path.dirname(currentModulePath);
  const candidates = [
    path.join(directory, `${CAPTURE_ENTRYPOINT}${extension}`),
    path.join(directory, 'internal', `${CAPTURE_ENTRYPOINT}${extension}`),
  ];
  const entryPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!entryPath) {
    throw new Error('React Native network capture entrypoint not found. Rebuild the package.');
  }
  return entryPath;
}
