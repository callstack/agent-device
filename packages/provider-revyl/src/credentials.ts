import {
  AppError,
  PROVIDER_CREDENTIAL_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';

export const REVYL_API_KEY_VARIABLE = 'REVYL_API_KEY';
export const REVYL_API_URL_VARIABLE = 'REVYL_API_URL';
export const REVYL_DEFAULT_BACKEND_URL = 'https://backend.revyl.ai';
/** The Revyl web app that pairs with the public backend: its session pages and API key settings. */
const REVYL_DEFAULT_APP_URL = 'https://app.revyl.ai';
/** Where a person signs in to Revyl, or signs up, and creates an API key. */
const REVYL_API_KEYS_URL = `${REVYL_DEFAULT_APP_URL}/settings/api-keys`;
/**
 * The DeviceRouter API origin that answers a direct attachment's upload URL and install requests.
 * The Router names this one origin for every session, so it is pinned like the Revyl origin.
 */
const REVYL_UPLOAD_ROUTER_ORIGIN = 'https://api.agent-device.dev';

/** Why a booked session's attachment is refused before any request. */
const REVYL_ATTACHMENT_REASONS = {
  // The booked session's attachment has a shape this plugin cannot drive.
  invalid: { reason: 'provider-attachment-invalid' },
  // The attachment names a Revyl URL whose origin is not https://backend.revyl.ai.
  originRefused: { reason: 'provider-attachment-origin-refused' },
} as const satisfies ReasonTable<'revyl provider'>;

/**
 * Where an attached session's calls go, with the token they carry: device actions under
 * `deviceProxyUrl` on Revyl, and the session read at `deviceSessionUrl`. The upload URL request goes
 * to the Router's `router.uploadUrlEndpoint` with `router.token` when the attachment names one, and
 * under `deviceSessionUrl` on Revyl otherwise. The install request goes to `router.installEndpoint`
 * when the attachment names one, and to the device proxy otherwise.
 */
export type RevylAttachedRoute = Readonly<{
  deviceProxyUrl: string;
  deviceSessionUrl: string;
  token: string;
  router?: RevylRouterRoute;
}>;

/** The Router routes that ask Revyl on the session's behalf, and the only token they accept. */
export type RevylRouterRoute = Readonly<{
  token: string;
  uploadUrlEndpoint: string;
  installEndpoint?: string;
}>;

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
    hint: `Set ${REVYL_API_KEY_VARIABLE} to a Revyl API key. A person creates one at ${REVYL_API_KEYS_URL}, after signing in or signing up.`,
    variables: [REVYL_API_KEY_VARIABLE],
  });
}

/**
 * The Revyl page that shows one session: the device live while it runs, then its recording and steps.
 * It opens for a signed-in member of the organization the API key belongs to. Only the public backend
 * has a known web app, so another backend gets no link.
 */
export function revylSessionViewerUrl(backendUrl: string, sessionId: string): string | undefined {
  if (new URL(backendUrl).origin !== REVYL_DEFAULT_BACKEND_URL) return undefined;
  return `${REVYL_DEFAULT_APP_URL}/sessions/${encodeURIComponent(sessionId)}`;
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

/** The URL that addresses the session's device: Revyl's device proxy. */
export function revylRouteIdentity(route: RevylAttachedRoute): string {
  return route.deviceProxyUrl;
}

/**
 * Reads where a booked session's calls go: a mobile platform and both Revyl URLs in `data`, each on
 * the Revyl origin and exactly as received.
 */
export function readRevylAttachedRoute(input: AttachmentInput): RevylAttachedRoute {
  if (input.platform !== 'ios' && input.platform !== 'android') throw invalidAttachment();
  // The same shape the client admits, so no input passes here and fails only at bind.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.sessionId)) throw invalidAttachment();
  const router = readRouterRoute(input);
  return {
    deviceProxyUrl: readRevylUrl(input.data.deviceProxyUrl),
    deviceSessionUrl: readRevylUrl(input.data.deviceSessionUrl),
    token: input.token,
    ...(router === undefined ? {} : { router }),
  };
}

const UPLOAD_TOKEN = /^rut_[A-Za-z0-9_-]{43}$/;

/**
 * Reads the Router routes. `uploadUrlEndpoint` and `uploadToken` are one pair: both present and well
 * formed, or both absent, which keeps every request on Revyl. `installEndpoint` comes only with that
 * pair. Each endpoint must be the Router's route for this session exactly, so the upload token
 * reaches no other session's route and no other origin.
 */
function readRouterRoute(input: AttachmentInput): RevylRouterRoute | undefined {
  const { uploadUrlEndpoint, installEndpoint, uploadToken: token } = input.data;
  if (uploadUrlEndpoint === undefined && installEndpoint === undefined && token === undefined)
    return undefined;
  if (
    typeof uploadUrlEndpoint !== 'string' ||
    typeof token !== 'string' ||
    !UPLOAD_TOKEN.test(token) ||
    token === input.token
  )
    throw invalidAttachment();
  const sessionRoutes = `${REVYL_UPLOAD_ROUTER_ORIGIN}/v1/sessions/${input.sessionId}/revyl/`;
  if (uploadUrlEndpoint !== `${sessionRoutes}upload-url`) throw invalidAttachment();
  if (installEndpoint === undefined) return { token, uploadUrlEndpoint };
  if (installEndpoint !== `${sessionRoutes}install`) throw invalidAttachment();
  return { token, uploadUrlEndpoint, installEndpoint };
}

/**
 * Revyl's execution API, followed by one or more plain segments. The service names the segments,
 * so only the prefix is pinned. No segment starts with a dot or holds an escape, so none can leave
 * the prefix.
 */
const EXECUTION_PATH = /^\/api\/v1\/execution(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/;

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
    hint: 'Run agent-device disconnect in this session, then connect again.',
  });
}
