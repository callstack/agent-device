import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { InspectorEvent } from '../react-devtools/metro-inspector.ts';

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

/** The entry shape `network dump` prints for a provider-backed source. */
export type ReactNativeNetworkEntry = {
  timestamp?: string;
  method?: string;
  url: string;
  status?: number;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  metadata?: Record<string, unknown>;
};

export const CAPTURE_MAX_REQUESTS = 100;
/** The same per-field cap the app-log reader applies, so both sources print the same way. */
export const NETWORK_MAX_PAYLOAD_CHARS = 2048;

const TEXT_MIME_PATTERN =
  /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded))|\+json|\+xml/i;

/**
 * The bounded request log a capture keeps. It applies `Network` events in arrival order and keeps
 * the newest CAPTURE_MAX_REQUESTS requests.
 */
export class NetworkRequestLog {
  #requests = new Map<string, CapturedRequest>();
  #dropped = 0;

  constructor(initial: readonly CapturedRequest[] = [], dropped = 0) {
    for (const request of initial) this.#requests.set(request.requestId, { ...request });
    this.#dropped = dropped;
  }

  get dropped(): number {
    return this.#dropped;
  }

  /** Applies one event. Returns the request id whose response body is now ready to read. */
  apply(event: InspectorEvent): string | undefined {
    const params = event.params;
    const requestId = readString(params.requestId);
    if (!requestId) return undefined;
    if (event.method === 'Network.requestWillBeSent') {
      this.#start(requestId, params);
      return undefined;
    }
    const request = this.#requests.get(requestId);
    if (!request) return undefined;
    if (event.method === 'Network.responseReceived') {
      const response = readRecord(params.response);
      request.status = readNumber(response?.status);
      request.mimeType = readString(response?.mimeType);
      request.responseHeaders = readHeaders(response?.headers);
    } else if (event.method === 'Network.loadingFinished') {
      request.endedTimestamp = secondsToMs(params.timestamp);
      return requestId;
    } else if (event.method === 'Network.loadingFailed') {
      request.endedTimestamp = secondsToMs(params.timestamp);
      request.failure = readString(params.errorText) ?? 'failed';
    }
    return undefined;
  }

  /** Stores the answer of `Network.getResponseBody` for a request. */
  attachBody(requestId: string, result: unknown): void {
    const request = this.#requests.get(requestId);
    const record = readRecord(result);
    const body = readString(record?.body);
    if (!request || body === undefined) return;
    request.responseBody = decodeBody(body, record?.base64Encoded === true, request.mimeType);
  }

  /** Requests in the order the app sent them. */
  list(): CapturedRequest[] {
    return [...this.#requests.values()];
  }

  #start(requestId: string, params: Record<string, unknown>): void {
    const request = readRecord(params.request);
    const url = readString(request?.url);
    if (!url) return;
    // A redirect reuses the request id: the new hop replaces the previous one.
    this.#requests.delete(requestId);
    this.#requests.set(requestId, {
      requestId,
      url,
      method: readString(request?.method),
      startedAt: secondsToMs(params.wallTime ?? params.timestamp),
      startedTimestamp: secondsToMs(params.timestamp),
      requestHeaders: readHeaders(request?.headers),
      requestBody: clip(readString(request?.postData) || undefined),
    });
    while (this.#requests.size > CAPTURE_MAX_REQUESTS) {
      const oldest = this.#requests.keys().next().value;
      if (oldest === undefined) break;
      this.#requests.delete(oldest);
      this.#dropped += 1;
    }
  }
}

/** The newest `limit` requests, newest first, with the fields `include` asks for. */
export function networkDumpEntries(
  requests: readonly CapturedRequest[],
  options: { limit: number; include: NetworkIncludeMode },
): ReactNativeNetworkEntry[] {
  const headers = options.include === 'headers' || options.include === 'all';
  const bodies = options.include === 'body' || options.include === 'all';
  return requests
    .slice(-options.limit)
    .reverse()
    .map((request) => {
      const entry: ReactNativeNetworkEntry = { url: request.url };
      if (request.startedAt !== undefined) {
        entry.timestamp = new Date(request.startedAt).toISOString();
      }
      if (request.method) entry.method = request.method;
      if (request.status !== undefined) entry.status = request.status;
      if (request.startedTimestamp !== undefined && request.endedTimestamp !== undefined) {
        entry.durationMs = Math.max(
          0,
          Math.round(request.endedTimestamp - request.startedTimestamp),
        );
      }
      if (headers && request.requestHeaders) entry.requestHeaders = request.requestHeaders;
      if (headers && request.responseHeaders) entry.responseHeaders = request.responseHeaders;
      if (bodies && request.requestBody !== undefined) entry.requestBody = request.requestBody;
      if (bodies && request.responseBody !== undefined) entry.responseBody = request.responseBody;
      if (request.failure) entry.metadata = { failure: request.failure };
      else if (request.endedTimestamp === undefined) entry.metadata = { pending: true };
      return entry;
    });
}

function decodeBody(body: string, base64Encoded: boolean, mimeType: string | undefined): string {
  if (!base64Encoded) return clip(body) ?? '';
  const bytes = Buffer.from(body, 'base64');
  // RN sends every body base64-encoded; only a textual MIME type is worth printing as text.
  if (mimeType && !TEXT_MIME_PATTERN.test(mimeType)) {
    return `<${mimeType} body, ${bytes.length} bytes>`;
  }
  return clip(bytes.toString('utf8')) ?? '';
}

function clip(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= NETWORK_MAX_PAYLOAD_CHARS
    ? value
    : `${value.slice(0, NETWORK_MAX_PAYLOAD_CHARS)}...<truncated>`;
}

/** CDP times are seconds: `wallTime` since the Unix epoch, `timestamp` on a monotonic clock. */
function secondsToMs(value: unknown): number | undefined {
  const seconds = readNumber(value);
  return seconds === undefined ? undefined : Math.round(seconds * 1000);
}

function readHeaders(value: unknown): Record<string, string> | undefined {
  const record = readRecord(value);
  if (!record) return undefined;
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(record)) {
    if (typeof headerValue === 'string') headers[name] = headerValue;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
