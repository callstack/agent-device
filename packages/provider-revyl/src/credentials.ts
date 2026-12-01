import { AppError, PROVIDER_CREDENTIAL_REASONS } from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';

export const REVYL_API_KEY_VARIABLE = 'REVYL_API_KEY';
export const REVYL_API_URL_VARIABLE = 'REVYL_API_URL';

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
 * Checks a booked session's input without I/O: a mobile platform, no plugin data, and a service
 * route that names this booking's Revyl path. The route identifies the assigned session across
 * renewals, so it is the assignment.
 */
export function inspectRevylAttachment(input: AttachmentInput): {
  target: 'mobile';
  assignment: string;
} {
  if (input.platform !== 'ios' && input.platform !== 'android') throw invalidAttachment();
  if (Object.keys(input.data).length > 0) throw invalidAttachment();
  // The same shape the client admits, so no input passes here and fails only at bind.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.sessionId)) throw invalidAttachment();
  const route = input.proxyBaseUrl === undefined ? undefined : URL.parse(input.proxyBaseUrl);
  if (
    !route ||
    route.username ||
    route.password ||
    route.search ||
    route.hash ||
    route.pathname !== attachedRoutePath(input.sessionId)
  )
    throw invalidAttachment();
  return { target: 'mobile', assignment: route.href };
}

function invalidAttachment(): AppError {
  return new AppError('COMMAND_FAILED', 'Invalid Revyl attachment.');
}
