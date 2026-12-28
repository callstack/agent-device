import { AppError, defaultHintForCode, type ReasonTable } from '@agent-device/kernel/errors';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import { registerRecoveryLink } from '@agent-device/command-output';
import { asCloudRecord, recordCloudServerProse } from '../cloud-response.ts';

export const CLOUD_SETUP_REASONS = {
  // The cloud account has not finished setup, so it cannot start a session or build yet.
  setupRequired: { reason: 'setup_required', commands: ['connect', 'build'] },
} as const satisfies ReasonTable<'cloud sessions'>;

const DEFAULT_MESSAGE = 'Finish the cloud account setup before you can start a session.';
const MESSAGE_PATTERN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,300}$/u;
const SETUP_PATH = '/app/settings';
const SETUP_URL_PATTERN = /^[!-~]{1,2048}$/;

/**
 * Reads the 403 answer for an account that has not finished setup. It is not a sign-in failure.
 * The setup link is shown only on the API origin, like the top-up link. The server's message is
 * recorded as server prose, so a message that echoes a credential is replaced by the local one,
 * and the typed refusal and its link stay.
 */
export function setupRequired(parsed: unknown, origin: string): AppError | undefined {
  const body = asCloudRecord(parsed);
  if (body?.error !== CLOUD_SETUP_REASONS.setupRequired.reason) return undefined;
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const setupUrl = readSetupUrl(body.setupUrl, origin);
  const details = {
    status: 403,
    reason: CLOUD_SETUP_REASONS.setupRequired.reason,
    // Without an accepted link, the hint stays the one this refusal had as COMMAND_FAILED.
    ...(setupUrl
      ? { hint: `Open ${setupUrl} to finish setup, then try again.`, setupUrl }
      : { hint: defaultHintForCode('COMMAND_FAILED') }),
  };
  const local = new AppError('ACCOUNT_ACTION_REQUIRED', DEFAULT_MESSAGE, details);
  if (!MESSAGE_PATTERN.test(message)) return local;
  return recordCloudServerProse(
    new AppError('ACCOUNT_ACTION_REQUIRED', message, { ...details }),
    [body.message],
    local,
  );
}

// Diagnostics redaction rewrites any URL query, so the link keeps only its origin and path: the
// printed link is then the link that is followed, and the web falls back to the current account.
export function readSetupUrl(value: unknown, origin: string): string | undefined {
  if (typeof value !== 'string' || !SETUP_URL_PATTERN.test(value)) return undefined;
  const url = parseCloudEndpoint(value, 'https:', 'http:');
  if (url?.origin !== origin || url.pathname !== SETUP_PATH) return undefined;
  return registerRecoveryLink(`${url.origin}${url.pathname}`);
}
