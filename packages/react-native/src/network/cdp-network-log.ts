import {
  NETWORK_CAPTURE_MAX_PAYLOAD_CHARS,
  NETWORK_CAPTURE_MAX_REQUESTS,
  type CapturedRequest,
} from '@agent-device/contracts/session-network-capture';
import type { InspectorEvent } from '../react-devtools/metro-inspector.ts';

const TEXT_MIME_PATTERN =
  /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded))|\+json|\+xml/i;

/**
 * The bounded request log a capture keeps. It applies `Network` events in arrival order and keeps
 * the newest NETWORK_CAPTURE_MAX_REQUESTS requests. `redact` runs over every URL, header value
 * and body before the log keeps it, as the app-log writer does before it writes a line.
 */
export class NetworkRequestLog {
  #requests = new Map<string, CapturedRequest>();
  #dropped = 0;
  readonly #redact: (text: string) => string;

  constructor(redact: (text: string) => string) {
    this.#redact = redact;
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
      request.responseHeaders = this.#headers(response?.headers);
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
    request.responseBody = clip(
      this.#redact(decodeBody(body, record?.base64Encoded === true, request.mimeType)),
    );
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
      url: this.#redact(url),
      method: readString(request?.method),
      startedAt: secondsToMs(params.wallTime ?? params.timestamp),
      startedTimestamp: secondsToMs(params.timestamp),
      requestHeaders: this.#headers(request?.headers),
      requestBody: clip(this.#optionalRedact(readString(request?.postData) || undefined)),
    });
    while (this.#requests.size > NETWORK_CAPTURE_MAX_REQUESTS) {
      const oldest = this.#requests.keys().next().value;
      if (oldest === undefined) break;
      this.#requests.delete(oldest);
      this.#dropped += 1;
    }
  }

  #optionalRedact(value: string | undefined): string | undefined {
    return value === undefined ? undefined : this.#redact(value);
  }

  #headers(value: unknown): Record<string, string> | undefined {
    const headers = readHeaders(value);
    if (!headers) return undefined;
    return Object.fromEntries(
      Object.entries(headers).map(([name, headerValue]) => [name, clip(this.#redact(headerValue))]),
    );
  }
}

function decodeBody(body: string, base64Encoded: boolean, mimeType: string | undefined): string {
  if (!base64Encoded) return body;
  const bytes = Buffer.from(body, 'base64');
  // RN sends every body base64-encoded; only a textual MIME type is worth printing as text.
  if (!mimeType || !TEXT_MIME_PATTERN.test(mimeType)) {
    return `<${mimeType || 'binary'} body, ${bytes.length} bytes>`;
  }
  return bytes.toString('utf8');
}

function clip(value: string): string;
function clip(value: string | undefined): string | undefined;
function clip(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= NETWORK_CAPTURE_MAX_PAYLOAD_CHARS
    ? value
    : `${value.slice(0, NETWORK_CAPTURE_MAX_PAYLOAD_CHARS)}...<truncated>`;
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
