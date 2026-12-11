import {
  AppError,
  PROVIDER_CREDENTIAL_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';

export const REVYL_API_KEY_VARIABLE = 'REVYL_API_KEY';
export const REVYL_API_URL_VARIABLE = 'REVYL_API_URL';
export const REVYL_DEFAULT_BACKEND_URL = 'https://backend.revyl.ai';

/** Why a booked session's attachment is refused before any request. */
const REVYL_ATTACHMENT_REASONS = {
  // The booked session's attachment has a shape this plugin cannot drive.
  invalid: { reason: 'provider-attachment-invalid' },
  // A direct attachment names a Revyl URL whose origin is not https://backend.revyl.ai.
  originRefused: { reason: 'provider-attachment-origin-refused' },
} as const satisfies ReasonTable<'revyl provider'>;

/**
 * Where an attached session's calls go, with the token they carry. `route` is the service route of
 * the booking. `direct` is Revyl itself: device actions under `deviceProxyUrl`, and the upload URL
 * under `deviceSessionUrl`.
 */
export type RevylAttachedRoute =
  | Readonly<{ kind: 'route'; proxyBaseUrl: string; token: string }>
  | Readonly<{ kind: 'direct'; deviceProxyUrl: string; deviceSessionUrl: string; token: string }>;

export type RevylCredentials = Readonly<{
  apiKey: string;
  /** Overrides the Revyl backend origin; unset uses the public backend. */
  apiUrl: string | undefined;
}>;

/**
 * Reads the Revyl credentials from a host environment. `command` names the entry point in the
 * refusal, so the caller who missed the key is told what to set and where to get it.
 */
export function requireRevylCredentials(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
): RevylCredentials {
  const apiKey = env[REVYL_API_KEY_VARIABLE]?.trim();
  if (apiKey) {
    return { apiKey, apiUrl: env[REVYL_API_URL_VARIABLE]?.trim() || undefined };
  }
  throw new AppError('INVALID_ARGS', `${command} requires a Revyl API key.`, {
    reason: PROVIDER_CREDENTIAL_REASONS.missing.reason,
    hint: `Set ${REVYL_API_KEY_VARIABLE} to a Revyl API key. Revyl issues keys to its customers; a partner integration gets one through Revyl's partner program.`,
    variables: [REVYL_API_KEY_VARIABLE],
  });
}

/** The route of one attached session: exactly `/v1/sessions/<booked id>/revyl`. */
function attachedRoutePath(sessionId: string): string {
  return `/v1/sessions/${sessionId}/revyl`;
}

/**
 * Checks a booked session's input without I/O. The URL that addresses the assigned session's device
 * identifies it across renewals, so it is the assignment.
 */
export function inspectRevylAttachment(input: AttachmentInput): {
  target: 'mobile';
  assignment: string;
} {
  return { target: 'mobile', assignment: revylRouteIdentity(readRevylAttachedRoute(input)) };
}

/** The URL that addresses the session's device: the service route, or Revyl's device proxy. */
export function revylRouteIdentity(route: RevylAttachedRoute): string {
  return route.kind === 'route' ? route.proxyBaseUrl : route.deviceProxyUrl;
}

/**
 * Reads where a booked session's calls go: a mobile platform, and either a service route that names
 * this booking's Revyl path with no plugin data, or no route and both Revyl URLs in `data`.
 */
export function readRevylAttachedRoute(input: AttachmentInput): RevylAttachedRoute {
  if (input.platform !== 'ios' && input.platform !== 'android') throw invalidAttachment();
  // The same shape the client admits, so no input passes here and fails only at bind.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.sessionId)) throw invalidAttachment();
  if (input.proxyBaseUrl === undefined) return readDirectRoute(input);
  if (Object.keys(input.data).length > 0) throw invalidAttachment();
  const route = URL.parse(input.proxyBaseUrl);
  if (
    !route ||
    route.username ||
    route.password ||
    route.search ||
    route.hash ||
    route.pathname !== attachedRoutePath(input.sessionId)
  )
    throw invalidAttachment();
  return { kind: 'route', proxyBaseUrl: route.href, token: input.token };
}

/**
 * Revyl's execution API, followed by one or more plain segments. The service names the segments,
 * so only the prefix is pinned. No segment starts with a dot or holds an escape, so none can leave
 * the prefix.
 */
const EXECUTION_PATH = /^\/api\/v1\/execution(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/;

/** A direct attachment: both URLs on the Revyl origin, each exactly as received. */
function readDirectRoute(input: AttachmentInput): RevylAttachedRoute {
  return {
    kind: 'direct',
    deviceProxyUrl: readRevylUrl(input.data.deviceProxyUrl),
    deviceSessionUrl: readRevylUrl(input.data.deviceSessionUrl),
    token: input.token,
  };
}

/**
 * The origin is compared after URL parsing, so the scheme, host and port must all match. The URL
 * must also be canonical, so no dot segment or escape reaches a path outside the execution API.
 */
function readRevylUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidAttachment();
  const url = URL.parse(raw);
  if (!url || url.username || url.password) throw invalidAttachment();
  if (url.origin !== REVYL_DEFAULT_BACKEND_URL) {
    throw new AppError('COMMAND_FAILED', 'The Revyl attachment names a URL off the Revyl origin.', {
      reason: REVYL_ATTACHMENT_REASONS.originRefused.reason,
    });
  }
  if (url.href !== raw || url.search || url.hash || !EXECUTION_PATH.test(url.pathname))
    throw invalidAttachment();
  return url.href;
}

function invalidAttachment(): AppError {
  return new AppError('COMMAND_FAILED', 'Invalid Revyl attachment.', {
    reason: REVYL_ATTACHMENT_REASONS.invalid.reason,
  });
}
