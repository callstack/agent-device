import type { NetworkIncludeMode } from '@agent-device/kernel/contracts';
import type { NetworkProviderEntry } from '@agent-device/contracts/network-runtime';
import {
  isSessionNetworkCaptureLive,
  NETWORK_CAPTURE_MAX_REQUESTS,
  parseSessionNetworkCapture,
  type CapturedRequest,
  type SessionNetworkCapture,
} from '@agent-device/contracts/session-network-capture';

export const REACT_NATIVE_NETWORK_BACKEND = 'react-native-devtools';

/** What a session's React Native capture says about `network dump`. */
export type SessionNetworkCaptureRead =
  | { kind: 'dump'; entries: NetworkProviderEntry[]; notes: string[] }
  /** The app-log reader answers, and this note says why the capture could not. */
  | { kind: 'fallback'; note: string }
  | { kind: 'none' };

/**
 * Reads a published capture. A live capture that attached answers. A capture that found a React
 * Native runtime it cannot use, or that ended, leaves a note beside the app-log answer. Anything
 * else, a native app included, says nothing.
 */
export function readSessionNetworkCapture(
  raw: string | undefined,
  request: { limit: number; include: NetworkIncludeMode },
  now = Date.now(),
): SessionNetworkCaptureRead {
  const capture = raw === undefined ? undefined : parseSessionNetworkCapture(raw);
  if (!capture) return { kind: 'none' };
  if (capture.state === 'unavailable') {
    const note = unavailableNote(capture);
    return note ? { kind: 'fallback', note } : { kind: 'none' };
  }
  if (capture.capturingSince === undefined) return { kind: 'none' };
  if (!isSessionNetworkCaptureLive(capture, now)) {
    return {
      kind: 'fallback',
      note: 'The React Native network capture of this session ended. Run open for the app again to restart it.',
    };
  }
  return {
    kind: 'dump',
    entries: networkCaptureEntries(capture.requests, request),
    notes: captureNotes(capture, request.include),
  };
}

/** The newest `limit` requests, newest first, with the fields `include` asks for. */
function networkCaptureEntries(
  requests: readonly CapturedRequest[],
  options: { limit: number; include: NetworkIncludeMode },
): NetworkProviderEntry[] {
  const headers = options.include === 'headers' || options.include === 'all';
  const bodies = options.include === 'body' || options.include === 'all';
  return requests
    .slice(-options.limit)
    .reverse()
    .map((request) => ({
      url: request.url,
      ...(request.startedAt !== undefined
        ? { timestamp: new Date(request.startedAt).toISOString() }
        : {}),
      ...(request.method ? { method: request.method } : {}),
      ...(request.status !== undefined ? { status: request.status } : {}),
      ...(request.startedTimestamp !== undefined && request.endedTimestamp !== undefined
        ? {
            durationMs: Math.max(0, Math.round(request.endedTimestamp - request.startedTimestamp)),
          }
        : {}),
      ...(headers && request.requestHeaders ? { requestHeaders: request.requestHeaders } : {}),
      ...(headers && request.responseHeaders ? { responseHeaders: request.responseHeaders } : {}),
      ...(bodies && request.requestBody !== undefined ? { requestBody: request.requestBody } : {}),
      ...(bodies && request.responseBody !== undefined
        ? { responseBody: request.responseBody }
        : {}),
      ...(request.failure
        ? { metadata: { failure: request.failure } }
        : request.endedTimestamp === undefined
          ? { metadata: { pending: true } }
          : {}),
    }));
}

function captureNotes(capture: SessionNetworkCapture, include: NetworkIncludeMode): string[] {
  const since = new Date(capture.capturingSince ?? capture.startedAt).toISOString();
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
function unavailableNote(capture: SessionNetworkCapture): string | undefined {
  switch (capture.reason) {
    case 'single-debugger':
      return "The app's React Native runtime accepts one debugger connection at a time, so network dump does not hold one. React Native 0.83 or newer shows the app's own requests here.";
    case 'network-domain-unavailable':
      return "The app's React Native runtime has no network inspection. React Native 0.83 or newer shows the app's own requests here.";
    default:
      return undefined;
  }
}
