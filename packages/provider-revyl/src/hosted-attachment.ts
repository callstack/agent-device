import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import { readRevylAttachedRoute } from './credentials.ts';
import type { RevylRuntimeRegistration } from './runtime.ts';

/**
 * The runtime of a booked session. It sends only device actions, to the session's route or to Revyl
 * directly, with the session's token. It never starts or stops the session, and keeps the device from
 * idling until expiry.
 */
export async function bindRevylAttachment(
  host: ProviderPluginHost,
  input: AttachmentInput,
): Promise<RevylRuntimeRegistration> {
  const route = readRevylAttachedRoute(input);
  const endsAt = Date.parse(input.expiresAt);
  if (!(endsAt > Date.now())) {
    throw new AppError('COMMAND_FAILED', 'The Revyl session token expired.', {
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
    });
  }
  const { createRevylRuntime } = await import('./runtime.ts');
  return createRevylRuntime({
    attached: { sessionId: input.sessionId, route, endsAt },
    clientVersion: host.clientVersion,
    diagnostics: host.diagnostics,
  });
}
