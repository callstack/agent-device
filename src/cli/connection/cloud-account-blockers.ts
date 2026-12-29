// What an account must do before a cloud session can start: the balance a refusal names, in
// micro-USD strings shown as dollars, and the Next step that links each blocker. It imports no
// other connection module, so every refusal reader can share it.

import { isRecoveryLink, registerRecoveryLink } from '@agent-device/command-output';
import { parseCloudEndpoint } from '../cloud-origin.ts';

export const MAX_RETRY_AFTER_SECONDS = 86_400;
export const MAX_USD_WHOLE_DIGITS = 13;
export const USD_FRACTION_DIGITS = 6;
export const MICROS_PER_USD = 10n ** BigInt(USD_FRACTION_DIGITS);
// Cloud responses may carry any amount as wide as the widest --max-usd cap.
const MICRO_USD_PATTERN = new RegExp(`^\\d{1,${MAX_USD_WHOLE_DIGITS + USD_FRACTION_DIGITS}}$`);
const TOP_UP_URL_PATTERN = /^[!-~]{1,2048}$/;
export const ACCOUNT_LIMIT_ACTION = 'raise the limit in the dashboard or wait for the next month';
export const ACCOUNT_LIMIT_HINT = 'Raise the limit in the dashboard or wait for the next month.';
const LIMIT_REFUSALS = {
  key_budget_exceeded: 'This API key reached its spending limit',
  account_cap_exceeded: 'The account reached its spending cap',
  member_budget_exceeded: 'You reached your spending limit in this team',
  sponsored_budget_exceeded: 'The sponsored budget is used up',
} as const;
export type LimitRefusal = keyof typeof LIMIT_REFUSALS;
/**
 * The message for each spending-limit refusal, shared by both creates and the readiness check. A
 * build can follow a create that got no answer, so its text does not claim that nothing started.
 */
export function limitRefusalMessage(reason: LimitRefusal, noun: 'session' | 'build' = 'session') {
  return `${LIMIT_REFUSALS[reason]}${noun === 'session' ? ', so no session was started' : ''}.`;
}
/** The message for a refusal while the account runs its maximum number of sessions. */
export const CONCURRENCY_LIMIT_MESSAGE =
  'The account already runs its maximum number of cloud sessions.';

/** One thing the account owner does before a session can start, with its link when known. */
export type AccountStep = { action: string; label: string; url?: string };

/**
 * The Next step for one or more account blockers: one sentence, then each link on its own line,
 * so a terminal can show every link apart from the prose.
 */
export function accountNextStep(steps: AccountStep[]): string {
  const names = steps.map((step) => step.action);
  const actions =
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
  const linked = steps.filter((step) => step.url);
  const sentence = `${actions.charAt(0).toUpperCase()}${actions.slice(1)}, then run the command again${linked.length > 0 ? ':' : '.'}`;
  if (linked.length === 1 && steps.length === 1) return `${sentence}\n${linked[0]!.url}`;
  return [sentence, ...linked.map((step) => `${step.label}: ${step.url}`)].join('\n');
}

type BalanceRefusal = {
  /** The sentence that states the amounts, with a leading space, or empty. */
  amounts: string;
  hint: string;
  details: {
    requiredUsdMicros?: string;
    availableUsdMicros?: string;
    shortfallUsdMicros?: string;
    topUpUrl?: string;
  };
};

/** Reads the balance fields of a 402 refusal: the amounts, the top-up link and the hint. */
export function readBalanceRefusal(
  body: Record<string, unknown> | undefined,
  origin: string,
): BalanceRefusal {
  const requiredUsdMicros = readMicroUsd(body?.requiredUsdMicros);
  const availableUsdMicros = readMicroUsd(body?.availableUsdMicros, { signed: true });
  const shortfallUsdMicros = readMicroUsd(body?.shortfallUsdMicros);
  const topUpUrl = readTopUpUrl(body?.topUpUrl, origin);
  const amounts =
    requiredUsdMicros && availableUsdMicros
      ? ` It needs at least ${formatUsdMicros(requiredUsdMicros)} and the balance is ${formatUsdMicros(availableUsdMicros)}${shortfallUsdMicros ? ` (short by ${formatUsdMicros(shortfallUsdMicros)})` : ''}.`
      : '';
  const topUp = 'Top up the balance.';
  return {
    amounts,
    hint: topUpUrl ? `${topUp}\nTop up at ${topUpUrl}` : topUp,
    details: {
      ...(requiredUsdMicros ? { requiredUsdMicros } : {}),
      ...(availableUsdMicros ? { availableUsdMicros } : {}),
      ...(shortfallUsdMicros ? { shortfallUsdMicros } : {}),
      ...(topUpUrl ? { topUpUrl } : {}),
    },
  };
}

/**
 * The Next step a person reads in a terminal for an `ACCOUNT_ACTION_REQUIRED` refusal, built from its
 * typed details. A link is shown only when this process validated it. Undefined keeps the hint for
 * another reason, and for a readiness failure (`details.blockers`), whose hint is phrased already.
 */
export function accountActionNextStep(
  details: Record<string, unknown> | undefined,
): string | undefined {
  if (!details || Array.isArray(details.blockers)) return undefined;
  if (details.reason === 'key_budget_exceeded' || details.reason === 'account_cap_exceeded') {
    return ACCOUNT_LIMIT_HINT;
  }
  if (details.reason === 'setup_required') {
    return isRecoveryLink(details.setupUrl)
      ? accountNextStep([{ action: 'finish setup', label: 'Setup', url: details.setupUrl }])
      : accountNextStep([{ action: 'ask the team owner to finish setup', label: 'Setup' }]);
  }
  if (details.reason === 'insufficient_balance') {
    return accountNextStep([
      {
        action: 'top up the balance',
        label: 'Top up',
        ...(isRecoveryLink(details.topUpUrl) ? { url: details.topUpUrl } : {}),
      },
    ]);
  }
  return undefined;
}

export function readMicroUsd(value: unknown, { signed = false } = {}): string | undefined {
  if (typeof value !== 'string') return undefined;
  const magnitude = signed ? value.replace(/^-/, '') : value;
  return MICRO_USD_PATTERN.test(magnitude) ? value : undefined;
}

// A billing link is shown to a person, so keep only a plain https (or loopback http) URL.
function readTopUpUrl(value: unknown, origin: string): string | undefined {
  if (typeof value !== 'string' || !TOP_UP_URL_PATTERN.test(value)) return undefined;
  const url = parseCloudEndpoint(value, 'https:', 'http:');
  if (
    url?.origin === origin &&
    url.pathname === '/app/billing' &&
    !url.search &&
    (!url.hash || url.hash === '#top-up')
  )
    return registerRecoveryLink(url.href);
  return undefined;
}

export function formatUsdMicros(micros: string): string {
  const negative = micros.startsWith('-');
  const digits = BigInt(negative ? micros.slice(1) : micros);
  const whole = digits / MICROS_PER_USD;
  const fraction = (digits % MICROS_PER_USD)
    .toString()
    .padStart(USD_FRACTION_DIGITS, '0')
    .replace(/0+$/, '');
  return `${negative ? '-' : ''}$${whole}.${fraction.padEnd(2, '0')}`;
}
