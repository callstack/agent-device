/** One HTTP request the app's runtime reported through the CDP `Network` domain. */
export type CapturedRequest = {
  requestId: string;
  url: string;
  method?: string;
  /** Unix epoch milliseconds, from the request's `wallTime`; only for display. */
  startedAt?: number;
  /**
   * Milliseconds on the CDP `timestamp` clock, which the spec defines as monotonic. Durations
   * subtract these two and never mix them with `startedAt`.
   */
  startedTimestamp?: number;
  endedTimestamp?: number;
  status?: number;
  mimeType?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  /** The runtime's failure text, such as `net::ERR_FAILED`. */
  failure?: string;
};

/**
 * Why a capture found the session app's runtime but holds no connection to it: the runtime serves
 * one debugger at a time, or it refused `Network.enable`.
 */
export type NetworkCaptureEndReason = 'single-debugger' | 'network-domain-unavailable';

/**
 * The control record of one session's React Native network capture. Only the client start writes
 * it, and only the daemon's session end removes it; the worker exits once it is missing or names
 * another token, so the worker never recreates the file whose removal ends it.
 */
export type SessionNetworkCaptureControl = {
  version: 1;
  /** Identifies one worker run; a new start replaces it, and the old worker exits. */
  token: string;
  appId: string;
  /** The session device's name, which the dev server reports for an iOS runtime. */
  deviceName?: string;
  serverUrl: string;
  startedAt: number;
};

/**
 * What the worker publishes beside the control record. `searching` looks for the runtime,
 * `capturing` holds `Network` enabled on it, and `unavailable` names why it gave up. A reader
 * trusts it only while the control record names the same token.
 */
export type SessionNetworkCaptureData = {
  version: 1;
  token: string;
  /** Refreshed on every worker tick; a stale heartbeat means the worker is gone. */
  heartbeatAt: number;
  state: 'searching' | 'capturing' | 'unavailable';
  reason?: NetworkCaptureEndReason;
  /** When `Network` was first enabled; requests before it were not recorded. */
  capturingSince?: number;
  requests: CapturedRequest[];
  dropped: number;
};

export const NETWORK_CAPTURE_HEARTBEAT_MS = 2_000;
export const NETWORK_CAPTURE_MAX_REQUESTS = 100;
/** The same per-field cap the app-log reader applies, so both sources print the same way. */
export const NETWORK_CAPTURE_MAX_PAYLOAD_CHARS = 2048;

/**
 * How old a heartbeat may be before the worker counts as gone. It covers the longest attach step,
 * a pending `Network.enable` included, during which the worker publishes nothing.
 */
export const NETWORK_CAPTURE_STALE_MS = 45_000;

export function isSessionNetworkCaptureLive(
  data: SessionNetworkCaptureData,
  now = Date.now(),
): boolean {
  return now - data.heartbeatAt <= NETWORK_CAPTURE_STALE_MS;
}

export function parseSessionNetworkCaptureControl(
  raw: string,
): SessionNetworkCaptureControl | undefined {
  const parsed = parseRecord(raw);
  return parsed &&
    typeof parsed.token === 'string' &&
    typeof parsed.appId === 'string' &&
    typeof parsed.serverUrl === 'string' &&
    typeof parsed.startedAt === 'number'
    ? (parsed as SessionNetworkCaptureControl)
    : undefined;
}

export function parseSessionNetworkCaptureData(raw: string): SessionNetworkCaptureData | undefined {
  const parsed = parseRecord(raw);
  return parsed &&
    typeof parsed.token === 'string' &&
    typeof parsed.heartbeatAt === 'number' &&
    typeof parsed.state === 'string' &&
    typeof parsed.dropped === 'number' &&
    Array.isArray(parsed.requests) &&
    parsed.requests.every(isCapturedRequest)
    ? (parsed as SessionNetworkCaptureData)
    : undefined;
}

function isCapturedRequest(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { url?: unknown }).url === 'string'
  );
}

function parseRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && (parsed as { version?: unknown }).version === 1
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
