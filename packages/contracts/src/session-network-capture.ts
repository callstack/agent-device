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
 * What a React Native network capture publishes for one session. `searching` looks for the
 * runtime, `capturing` holds `Network` enabled on it, and `unavailable` names why it gave up.
 */
export type SessionNetworkCapture = {
  version: 1;
  /** Identifies one worker run; a new start replaces it, and the old worker exits. */
  token: string;
  appId: string;
  /** The session device's name, which the dev server reports for an iOS runtime. */
  deviceName?: string;
  serverUrl: string;
  startedAt: number;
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

export function isSessionNetworkCaptureLive(
  capture: SessionNetworkCapture,
  now = Date.now(),
): boolean {
  return now - capture.heartbeatAt <= 4 * NETWORK_CAPTURE_HEARTBEAT_MS;
}

export function parseSessionNetworkCapture(raw: string): SessionNetworkCapture | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<SessionNetworkCapture> | null;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.token !== 'string' ||
      typeof parsed.appId !== 'string' ||
      typeof parsed.heartbeatAt !== 'number' ||
      !Array.isArray(parsed.requests)
    ) {
      return undefined;
    }
    return parsed as SessionNetworkCapture;
  } catch {
    return undefined;
  }
}
