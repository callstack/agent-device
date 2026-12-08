import fs from 'node:fs';
import path from 'node:path';
import { safeSessionName } from '@agent-device/host-kit/session-paths';
import type { ReasonTable } from '@agent-device/kernel/errors';
import type { MetroSessionScope } from '../metro/metro-session-hints.ts';
import type { CapturedRequest } from './cdp-network-log.ts';

/** Why a capture holds no connection to the app's runtime. */
export const NETWORK_CAPTURE_REASONS = {
  // No dev server answered at the session's dev-server address when the capture started.
  devServerUnresolved: { reason: 'react_native_dev_server_unresolved' },
  // The dev server lists no React Native runtime for the session's app.
  noRuntime: { reason: 'react_native_runtime_not_found' },
  // The runtime serves one debugger at a time; holding it would detach the developer's debugger.
  singleDebugger: { reason: 'react_native_single_debugger' },
  // The runtime refused `Network.enable`: React Native before 0.83, or several hosts registered.
  networkDomainUnavailable: { reason: 'react_native_network_domain_unavailable' },
} as const satisfies ReasonTable<'network'>;

export type NetworkCaptureReason =
  (typeof NETWORK_CAPTURE_REASONS)[keyof typeof NETWORK_CAPTURE_REASONS]['reason'];

/**
 * What a capture worker publishes. `searching` looks for the runtime, `capturing` holds `Network`
 * enabled on it, and `unavailable` names why it gave up.
 */
export type NetworkCaptureRecord = {
  version: 1;
  /** Identifies one worker run; a new start or a stop replaces it, and the old worker exits. */
  token: string;
  /** The session that owns the record; session names that map to one file name do not share it. */
  session: string;
  /** The worker process, once it has started. */
  pid?: number;
  appId: string;
  /** The session device's name, which the dev server reports for an iOS runtime. */
  deviceName?: string;
  startedAt: number;
  /** Refreshed on every worker tick; a stale heartbeat means the worker is gone. */
  heartbeatAt: number;
  state: 'searching' | 'capturing' | 'unavailable';
  reason?: NetworkCaptureReason;
  serverUrl?: string;
  /** When `Network` was first enabled; requests before it were not recorded. */
  capturingSince?: number;
  requests: CapturedRequest[];
  dropped: number;
};

export const CAPTURE_HEARTBEAT_MS = 2_000;
const CAPTURE_STALE_MS = 4 * CAPTURE_HEARTBEAT_MS;

function networkCapturePath(scope: MetroSessionScope): string {
  return path.join(
    scope.stateDir,
    'metro-sessions',
    `${safeSessionName(scope.session)}.network.json`,
  );
}

/** Touched by each dump; the worker exits after a long time without one. */
function networkCaptureReadMarkerPath(scope: MetroSessionScope): string {
  return path.join(
    scope.stateDir,
    'metro-sessions',
    `${safeSessionName(scope.session)}.network-read`,
  );
}

export function networkCaptureLogPath(scope: MetroSessionScope): string {
  return path.join(
    scope.stateDir,
    'metro-sessions',
    `${safeSessionName(scope.session)}.network.log`,
  );
}

export function readNetworkCaptureRecord(
  scope: MetroSessionScope,
): NetworkCaptureRecord | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(networkCapturePath(scope), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<NetworkCaptureRecord> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.token !== 'string' ||
      parsed.session !== scope.session ||
      typeof parsed.appId !== 'string' ||
      typeof parsed.heartbeatAt !== 'number' ||
      !Array.isArray(parsed.requests)
    ) {
      return undefined;
    }
    return parsed as NetworkCaptureRecord;
  } catch {
    return undefined;
  }
}

/** Replaces the record atomically, so a reader never sees a partial file. */
export function writeNetworkCaptureRecord(
  scope: MetroSessionScope,
  record: NetworkCaptureRecord,
): void {
  const filePath = networkCapturePath(scope);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record), 'utf8');
  fs.renameSync(temporary, filePath);
}

export function removeNetworkCaptureRecord(scope: MetroSessionScope): void {
  fs.rmSync(networkCapturePath(scope), { force: true });
  fs.rmSync(networkCaptureReadMarkerPath(scope), { force: true });
}

export function isNetworkCaptureLive(record: NetworkCaptureRecord, now = Date.now()): boolean {
  return now - record.heartbeatAt <= CAPTURE_STALE_MS;
}

export function markNetworkCaptureRead(scope: MetroSessionScope): void {
  try {
    const marker = networkCaptureReadMarkerPath(scope);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '', 'utf8');
  } catch {}
}

export function readNetworkCaptureLastRead(scope: MetroSessionScope): number | undefined {
  try {
    return fs.statSync(networkCaptureReadMarkerPath(scope)).mtimeMs;
  } catch {
    return undefined;
  }
}
