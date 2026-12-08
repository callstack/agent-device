import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';
import {
  isSessionNetworkCaptureLive,
  NETWORK_CAPTURE_MAX_REQUESTS,
  parseSessionNetworkCaptureControl,
  parseSessionNetworkCaptureData,
  type CapturedRequest,
  type SessionNetworkCaptureData,
} from '@agent-device/contracts/session-network-capture';

export const REACT_NATIVE_NETWORK_BACKEND = 'react-native-devtools';

/** What a session's React Native capture says about `network dump`. */
export type SessionNetworkCaptureRead =
  | { kind: 'dump'; entries: NetworkProviderEntry[]; notes: string[] }
  /** The app-log reader answers, and this note says why the capture could not. */
  | { kind: 'fallback'; note: string }
  | { kind: 'none' };

/**
 * Reads a published capture: the worker's data counts only while the control record names the same
 * token, so data a worker wrote after its session ended is ignored, and only while the control
 * record names the app the session drives now. A live capture that attached
 * answers. A capture that found a React Native runtime it cannot use, or that ended, leaves a note
 * beside the app-log answer. Anything else, a native app included, says nothing.
 */
export function readSessionNetworkCapture(
  files: { control?: string; data?: string },
  request: { limit: number; include: NetworkIncludeMode; appId: string | undefined },
  now = Date.now(),
): SessionNetworkCaptureRead {
  const control =
    files.control === undefined ? undefined : parseSessionNetworkCaptureControl(files.control);
  const data = files.data === undefined ? undefined : parseSessionNetworkCaptureData(files.data);
  if (!control || !data || data.token !== control.token || control.appId !== request.appId) {
    return { kind: 'none' };
  }
  if (data.state === 'unavailable') {
    const note = unavailableNote(data);
    return note ? { kind: 'fallback', note } : { kind: 'none' };
  }
  if (data.capturingSince === undefined) return { kind: 'none' };
  if (!isSessionNetworkCaptureLive(data, now)) {
    return {
      kind: 'fallback',
      note: 'The React Native network capture of this session ended. Run open for the app again to restart it.',
    };
  }
  return {
    kind: 'dump',
    entries: data.requests
      .slice(-request.limit)
      .reverse()
      .map((captured) => networkCaptureEntry(captured, request.include)),
    notes: captureNotes(data, request.include),
  };
}

/** One request with the fields `include` asks for. */
function networkCaptureEntry(
  request: CapturedRequest,
  include: NetworkIncludeMode,
): NetworkProviderEntry {
  return {
    url: request.url,
    ...summaryFields(request),
    ...(include === 'headers' || include === 'all' ? headerFields(request) : {}),
    ...(include === 'body' || include === 'all' ? bodyFields(request) : {}),
    ...progressFields(request),
  };
}

function summaryFields(request: CapturedRequest): Partial<NetworkProviderEntry> {
  return {
    ...(request.startedAt !== undefined
      ? { timestamp: new Date(request.startedAt).toISOString() }
      : {}),
    ...(request.method ? { method: request.method } : {}),
    ...(request.status !== undefined ? { status: request.status } : {}),
    ...durationField(request),
  };
}

function durationField(request: CapturedRequest): Partial<NetworkProviderEntry> {
  const { startedTimestamp, endedTimestamp } = request;
  return startedTimestamp !== undefined && endedTimestamp !== undefined
    ? { durationMs: Math.max(0, Math.round(endedTimestamp - startedTimestamp)) }
    : {};
}

function headerFields(request: CapturedRequest): Partial<NetworkProviderEntry> {
  return {
    ...(request.requestHeaders ? { requestHeaders: request.requestHeaders } : {}),
    ...(request.responseHeaders ? { responseHeaders: request.responseHeaders } : {}),
  };
}

function bodyFields(request: CapturedRequest): Partial<NetworkProviderEntry> {
  return {
    ...(request.requestBody !== undefined ? { requestBody: request.requestBody } : {}),
    ...(request.responseBody !== undefined ? { responseBody: request.responseBody } : {}),
  };
}

function progressFields(request: CapturedRequest): Partial<NetworkProviderEntry> {
  if (request.failure) return { metadata: { failure: request.failure } };
  return request.endedTimestamp === undefined ? { metadata: { pending: true } } : {};
}

function captureNotes(capture: SessionNetworkCaptureData, include: NetworkIncludeMode): string[] {
  const since = new Date(capture.capturingSince ?? capture.heartbeatAt).toISOString();
  const notes = [
    `Requests come from the app's React Native runtime through the dev server debugger, recorded since ${since}. Requests sent before then were not recorded.`,
  ];
  if (capture.state === 'searching') {
    notes.push(
      'The app runtime is disconnected (app relaunch or closed). The capture reconnects when the app runs again.',
    );
  }
  if (capture.dropped > 0) {
    notes.push(
      `${capture.dropped} older requests were dropped; the capture keeps the newest ${NETWORK_CAPTURE_MAX_REQUESTS}.`,
    );
  }
  if (include === 'headers' || include === 'all') {
    notes.push(
      'Request headers list what the app set. The native HTTP stack adds others, such as User-Agent, after that.',
    );
  }
  return notes;
}

/** A runtime that showed up but cannot be captured gets a note; no runtime at all gets none. */
function unavailableNote(capture: SessionNetworkCaptureData): string | undefined {
  switch (capture.reason) {
    case 'single-debugger':
      return "The app's React Native runtime accepts one debugger connection at a time, so network dump does not hold one. React Native 0.83 or newer shows the app's own requests here.";
    case 'network-domain-unavailable':
      return "The app's React Native runtime has no network inspection. React Native 0.83 or newer shows the app's own requests here.";
    default:
      return undefined;
  }
}
