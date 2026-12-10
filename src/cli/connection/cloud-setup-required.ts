import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import { asCloudRecord } from '../cloud-response.ts';
import {
  accountNextStep,
  readBalanceShortfall,
  type AccountStep,
} from './cloud-create-rejection.ts';

export const CLOUD_SETUP_REASONS = {
  // The cloud account has not finished setup, so it cannot start a session yet.
  setupRequired: { reason: 'setup_required', commands: ['connect'] },
} as const satisfies ReasonTable<'cloud sessions'>;

const DEFAULT_MESSAGE = 'Finish the cloud account setup before you can start a session.';
const MESSAGE_PATTERN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,300}$/u;
const SETUP_PATH = '/app/settings';
const SETUP_URL_PATTERN = /^[!-~]{1,2048}$/;

/**
 * Reads the 403 answer for an account that has not finished setup. It is not a sign-in failure.
 * The setup link is shown only on the API origin, like the top-up link. A team member gets no
 * link, because only the team owner can finish setup. When the same answer carries the balance
 * fields, the balance would also refuse the session, so one error names both blockers.
 */
export function setupRequired(parsed: unknown, origin: string): AppError | undefined {
  const body = asCloudRecord(parsed);
  if (body?.error !== CLOUD_SETUP_REASONS.setupRequired.reason) return undefined;
  const text = typeof body.message === 'string' ? body.message.trim() : '';
  const message = MESSAGE_PATTERN.test(text) ? text : DEFAULT_MESSAGE;
  const setupUrl = readSetupUrl(body.setupUrl, origin);
  const setup: AccountStep = setupUrl
    ? { action: 'finish setup', label: 'Setup', url: setupUrl }
    : { action: 'ask the team owner to finish setup', label: 'Setup' };
  const balance = readBalanceShortfall(body, origin);
  return new AppError(
    'ACCOUNT_ACTION_REQUIRED',
    balance.present ? `${message} The balance is also too low.${balance.amounts}` : message,
    {
      status: 403,
      reason: CLOUD_SETUP_REASONS.setupRequired.reason,
      hint: accountNextStep(balance.present ? [setup, balance.step] : [setup]),
      ...(setupUrl ? { setupUrl } : {}),
      ...(balance.present ? balance.details : {}),
    },
  );
}

// Diagnostics redaction rewrites any URL query, so the link keeps only its origin and path: the
// printed link is then the link that is followed, and the web falls back to the current account.
function readSetupUrl(value: unknown, origin: string): string | undefined {
  if (typeof value !== 'string' || !SETUP_URL_PATTERN.test(value)) return undefined;
  const url = parseCloudEndpoint(value, 'https:', 'http:');
  if (url?.origin !== origin || url.pathname !== SETUP_PATH) return undefined;
  return `${url.origin}${url.pathname}`;
}
