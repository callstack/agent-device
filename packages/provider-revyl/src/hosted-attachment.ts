import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import type { RevylRuntimeRegistration } from './runtime.ts';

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
  const route = input.proxyBaseUrl === undefined ? undefined : URL.parse(input.proxyBaseUrl);
  if (!route || route.pathname !== attachedRoutePath(input.sessionId)) throw invalidAttachment();
  return { target: 'mobile', assignment: route.href };
}

/**
 * The runtime of a booked session. It sends only device actions to the session's route with its
 * scoped token, never starts or stops the session, and keeps the device from idling until expiry.
 */
export async function bindRevylAttachment(
  host: ProviderPluginHost,
  input: AttachmentInput,
): Promise<RevylRuntimeRegistration> {
  const { assignment: proxyBaseUrl } = inspectRevylAttachment(input);
  const endsAt = Date.parse(input.expiresAt);
  if (!(endsAt > Date.now())) {
    throw new AppError('COMMAND_FAILED', 'The Revyl session token expired.', {
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
    });
  }
  const { createRevylRuntime } = await import('./runtime.ts');
  return createRevylRuntime({
    attached: { sessionId: input.sessionId, route: { proxyBaseUrl, token: input.token }, endsAt },
    clientVersion: host.clientVersion,
  });
}

function invalidAttachment(): AppError {
  return new AppError('COMMAND_FAILED', 'Invalid Revyl attachment.');
}
