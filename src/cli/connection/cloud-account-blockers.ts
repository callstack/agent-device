// What an account must do before a cloud session can start: the balance a refusal names, in
// micro-USD strings shown as dollars, and the Next step that links each blocker. It imports no
// other connection module, so every refusal reader can share it.

import { parseCloudEndpoint } from '../cloud-origin.ts';

export const MAX_USD_WHOLE_DIGITS = 13;
export const USD_FRACTION_DIGITS = 6;
export const MICROS_PER_USD = 10n ** BigInt(USD_FRACTION_DIGITS);
// Cloud responses may carry any amount as wide as the widest --max-usd cap.
const MICRO_USD_PATTERN = new RegExp(`^\\d{1,${MAX_USD_WHOLE_DIGITS + USD_FRACTION_DIGITS}}$`);
const TOP_UP_URL_PATTERN = /^[!-~]{1,2048}$/;

/** One thing the account owner does before a session can start, with its link when known. */
export type AccountStep = { action: string; label: string; url?: string };

/**
 * The Next step for one or more account blockers: one sentence, then each link on its own line,
 * so a terminal can show every link apart from the prose.
 */
export function accountNextStep(steps: AccountStep[]): string {
  const actions = steps.map((step) => step.action).join(' and ');
  const linked = steps.filter((step) => step.url);
  const sentence = `${actions.charAt(0).toUpperCase()}${actions.slice(1)}, then run the command again${linked.length > 0 ? ':' : '.'}`;
  if (linked.length === 1 && steps.length === 1) return `${sentence}\n${linked[0]!.url}`;
  return [sentence, ...linked.map((step) => `${step.label}: ${step.url}`)].join('\n');
}

type BalanceShortfall = {
  /** Whether the body carried any balance amount at all. */
  present: boolean;
  /** The sentence that states the amounts, with a leading space, or empty. */
  amounts: string;
  step: AccountStep;
  details: {
    requiredUsdMicros?: string;
    availableUsdMicros?: string;
    shortfallUsdMicros?: string;
    topUpUrl?: string;
  };
};

/** Reads the balance fields a 402, or a 403 setup refusal that would also fail on balance, carries. */
export function readBalanceShortfall(
  body: Record<string, unknown> | undefined,
  origin: string,
): BalanceShortfall {
  const requiredUsdMicros = readMicroUsd(body?.requiredUsdMicros);
  const availableUsdMicros = readMicroUsd(body?.availableUsdMicros, { signed: true });
  const shortfallUsdMicros = readMicroUsd(body?.shortfallUsdMicros);
  const topUpUrl = readTopUpUrl(body?.topUpUrl, origin);
  const amounts =
    requiredUsdMicros && availableUsdMicros
      ? ` It needs at least ${formatUsdMicros(requiredUsdMicros)} and the balance is ${formatUsdMicros(availableUsdMicros)}${shortfallUsdMicros ? ` (short by ${formatUsdMicros(shortfallUsdMicros)})` : ''}.`
      : '';
  const action = shortfallUsdMicros
    ? `top up ${formatUsdMicros(shortfallUsdMicros)}`
    : 'top up the balance';
  return {
    present: Boolean(requiredUsdMicros || availableUsdMicros || shortfallUsdMicros),
    amounts,
    step: { action, label: 'Top up', ...(topUpUrl ? { url: topUpUrl } : {}) },
    details: {
      ...(requiredUsdMicros ? { requiredUsdMicros } : {}),
      ...(availableUsdMicros ? { availableUsdMicros } : {}),
      ...(shortfallUsdMicros ? { shortfallUsdMicros } : {}),
      ...(topUpUrl ? { topUpUrl } : {}),
    },
  };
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
    return url.href;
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
