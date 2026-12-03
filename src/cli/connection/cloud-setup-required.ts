import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { asCloudRecord } from '../cloud-response.ts';

export const CLOUD_SETUP_REASONS = {
  // The cloud account has not finished setup, so it cannot start a session yet.
  setupRequired: { reason: 'setup_required', commands: ['connect'] },
} as const satisfies ReasonTable<'cloud sessions'>;

const DEFAULT_MESSAGE = 'Finish the cloud account setup before you can start a session.';
const MESSAGE_PATTERN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,300}$/u;
const SETUP_URL_PATTERN = /^[!-~]{1,2048}$/;

/** Reads the 403 answer for an account that has not finished setup. It is not a sign-in failure. */
export function setupRequired(parsed: unknown): AppError | undefined {
  const body = asCloudRecord(parsed);
  if (body?.error !== CLOUD_SETUP_REASONS.setupRequired.reason) return undefined;
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const setupUrl = readSetupUrl(body.setupUrl);
  return new AppError('COMMAND_FAILED', MESSAGE_PATTERN.test(message) ? message : DEFAULT_MESSAGE, {
    status: 403,
    reason: CLOUD_SETUP_REASONS.setupRequired.reason,
    ...(setupUrl ? { hint: `Open ${setupUrl} to finish setup, then try again.`, setupUrl } : {}),
  });
}

// The setup page lives on the web origin, not the API origin, so only the scheme and form are checked.
function readSetupUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !SETUP_URL_PATTERN.test(value)) return undefined;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return undefined;
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
}
