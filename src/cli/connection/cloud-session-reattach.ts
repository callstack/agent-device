import { type CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { AppError } from '@agent-device/kernel/errors';
import { cloudSessionEnded } from './cloud-connection-record.ts';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  readCloudJsonResponse,
} from '../cloud-response.ts';
import {
  endAttachmentByDeadline,
  exposesAttachmentCredential,
  isUsablePluginAttachment,
  parseCloudAttachment,
  type PluginCloudAttachment,
} from './cloud-attachment-schema.ts';
import { clientUpgradeRequired, isClientUpgradeRequired } from './cloud-client-upgrade.ts';
import {
  assertSafeAllocationId,
  fetchCloudRelease,
  invalidSession,
  isSessionId,
  MAX_SESSION_RESPONSE_BYTES,
} from './cloud-session-api.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';

type CloudAccess = Parameters<typeof fetchCloudRelease>[1];

/**
 * Requests a fresh attachment for an existing booking by id. Only `attach=1` rotates the scoped
 * token; a status lookup does not. `attachMode` asks for the attachment form the installed plugin
 * declares. The answer must name the same booking, platform and plugin. Its deadline may move
 * earlier, never later.
 */
export async function reattachCloudSession(
  access: CloudAccess,
  booking: {
    id: string;
    platform: CloudPlatform;
    plugin: string;
    deadlineAt: string;
    attachMode?: 'direct';
  },
  signal: AbortSignal,
): Promise<{ attachment: PluginCloudAttachment; deadlineAt: string }> {
  if (!isSessionId(booking.id)) throw invalidSession();
  assertSafeAllocationId(booking.id, access);
  const url = new URL(`/v1/sessions/${booking.id}?attach=1`, access.cloudBaseUrl);
  if (booking.attachMode) url.searchParams.set('attachMode', booking.attachMode);
  const response = await fetchCloudRelease(url, access, 'GET', signal);
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError('COMMAND_FAILED', 'The cloud service could not find the session.', {
      reason: CLOUD_SESSION_API_REASONS.sessionNotFound.reason,
      status: response.status,
    });
  }
  const body = asCloudRecord(
    await readCloudJsonResponse(response, {
      origin: url.origin,
      rejectedMessage: 'Cloud session API could not renew the session attachment.',
      maxBytes: MAX_SESSION_RESPONSE_BYTES,
      // Only the documented answer for this booking ends it; any other refusal stays retriable.
      classifyRejectedBody: (parsed) => {
        const refusal = asCloudRecord(parsed);
        if (response.status === 422 && isClientUpgradeRequired(refusal))
          return clientUpgradeRequired(response.status, refusal, [
            access.accessToken,
            ...(access.credentials ?? []),
          ]);
        if (
          response.status === 503 &&
          refusal?.error === CLOUD_SESSION_API_REASONS.vendorUnavailable.reason
        )
          return vendorUnavailableOnRenewal();
        return response.status === 409 && endsBooking(refusal, booking.id)
          ? cloudSessionEnded()
          : undefined;
      },
    }),
  );
  if (!body || body.id !== booking.id) throw invalidSession();
  const deadlineAt = canonicalCloudTimestamp(body.deadlineAt);
  if (isElapsed(deadlineAt)) throw cloudSessionEnded();
  const attachment = endAttachmentByDeadline(
    parseCloudAttachment(body.attach, body.transport),
    deadlineAt,
  );
  if (
    body.platform !== booking.platform ||
    !deadlineAt ||
    Date.parse(deadlineAt) > Date.parse(booking.deadlineAt) ||
    attachment?.kind !== 'plugin' ||
    attachment.plugin !== booking.plugin ||
    exposesAttachmentCredential(attachment, [access.accessToken, ...(access.credentials ?? [])]) ||
    !isUsablePluginAttachment(attachment, deadlineAt)
  )
    throw invalidSession();
  return { attachment, deadlineAt };
}

/**
 * The documented answer that a booking ended: `session_not_running`. Its `id` and `state` are
 * optional, but when present they must name this booking and a terminal state.
 */
function endsBooking(refusal: Record<string, unknown> | undefined, id: string): boolean {
  const { error, id: named, state } = refusal ?? {};
  return (
    error === 'session_not_running' &&
    (named === undefined || named === id) &&
    (state === undefined || state === 'ending' || state === 'failed' || state === 'settled')
  );
}

/** The session keeps running: only its credential could not be issued now. */
function vendorUnavailableOnRenewal(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The cloud service could not renew the vendor credential.',
    {
      status: 503,
      reason: CLOUD_SESSION_API_REASONS.vendorUnavailable.reason,
      retriable: true,
      hint: 'A connected session keeps running: run agent-device connect again later, or run agent-device disconnect to end it. A first connect that fails here ends its new session.',
    },
  );
}

function isElapsed(deadlineAt: string | undefined): boolean {
  return deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now();
}
