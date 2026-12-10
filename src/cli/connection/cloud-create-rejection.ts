// The failure a refused session create reports: a typed refusal for each reason this client knows,
// and otherwise the generic refusal with the server's own sanitized explanation. Amounts in a
// refusal are micro-USD strings, shown as dollars.

import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import { isCanonicalPackageName } from '@agent-device/contracts/hosted-attachment';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import { readCloudServerText, recordCloudServerProse } from '../cloud-response.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import { hostedPluginRequiredError } from './cloud-plugin-attachment.ts';

export const MAX_USD_WHOLE_DIGITS = 13;
export const USD_FRACTION_DIGITS = 6;
export const MICROS_PER_USD = 10n ** BigInt(USD_FRACTION_DIGITS);
// Cloud responses may carry any amount as wide as the widest --max-usd cap.
const MICRO_USD_PATTERN = new RegExp(`^\\d{1,${MAX_USD_WHOLE_DIGITS + USD_FRACTION_DIGITS}}$`);
const TOP_UP_URL_PATTERN = /^[!-~]{1,2048}$/;
const LIMIT_HINT = 'Raise the limit in the dashboard or wait for the next month.';
const LIMIT_REFUSAL_MESSAGES = {
  key_budget_exceeded: 'This API key reached its spending limit, so no session was started.',
  account_cap_exceeded: 'The account reached its spending cap, so no session was started.',
} as const;
export const CREATE_REJECTED_MESSAGE = 'Cloud session API could not create a session.';

/** A refused explicit offering that needs a plugin this client did not offer. */
function pluginRequiredRejection(requiredPackage: unknown, status: number): AppError {
  const plugin = isCanonicalPackageName(requiredPackage) ? requiredPackage : undefined;
  if (!plugin) return genericCreateRejection(status);
  // A refused create booked nothing, so no disconnect is needed.
  const error = hostedPluginRequiredError(plugin, false);
  error.details = { ...error.details, status };
  return error;
}

export function parseCreateRejection(
  status: 400 | 402 | 409 | 422 | 429,
  body: Record<string, unknown> | undefined,
  needs: string[] | undefined,
  origin: string,
): AppError {
  const reason = body?.error;
  if (status === 400) return requestRejection(body);
  if (status === 422 && reason === CLOUD_ATTACHMENT_REASONS.pluginRequired.reason) {
    return pluginRequiredRejection(body?.requiredPackage, status);
  }
  if (status === 422) return eligibilityRejection(body, needs);
  if (status === 402)
    return accountLimitRejection(reason, status) ?? insufficientBalance(body, origin);
  if (status === 409 && reason === 'session_not_running') {
    return new AppError('COMMAND_FAILED', 'The cloud session is no longer running.', {
      status,
      reason,
    });
  }
  if (status === 429 && reason === 'concurrency_limit') {
    return new AppError(
      'COMMAND_FAILED',
      'The account already runs its maximum number of cloud sessions. Disconnect one, then try again.',
      { status, reason },
    );
  }
  return genericCreateRejection(status, undefined, body);
}

/**
 * A refusal with no reason this client knows still carries the server's own explanation, whatever
 * its 4xx status. A 401 or 403 stays an authorization failure.
 */
export function genericCreateRejection(
  status: number,
  reason?: 'invalid_request',
  body?: Record<string, unknown>,
): AppError {
  const code = status === 401 || status === 403 ? 'UNAUTHORIZED' : 'COMMAND_FAILED';
  const explanation = readCloudServerText(body?.message) ?? readCloudServerText(body?.detail);
  const hint = readCloudServerText(body?.hint);
  const plain = new AppError(code, CREATE_REJECTED_MESSAGE, {
    status,
    ...(reason ? { reason } : {}),
  });
  if (!explanation && !hint) return plain;
  const shown = explanation ? `${CREATE_REJECTED_MESSAGE.slice(0, -1)}: ${explanation}` : null;
  const details = { ...plain.details, ...(hint ? { hint } : {}) };
  const error = new AppError(code, shown ?? CREATE_REJECTED_MESSAGE, details);
  return recordCloudServerProse(error, [body?.message, body?.detail, body?.hint], plain);
}

export function appSourceUnsupported(status: 400 | 404 | 405): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The cloud API or offering cannot start a session with --app-url.',
    { status, reason: CLOUD_SESSION_API_REASONS.appSourceUnsupported.reason },
  );
}

function requestRejection(body: Record<string, unknown> | undefined): AppError {
  const status = 400;
  const reason = body?.error;
  if (reason === CLOUD_SESSION_API_REASONS.appSourceUnsupported.reason)
    return appSourceUnsupported(status);
  if (reason === CLOUD_SESSION_API_REASONS.invalidAppSource.reason) {
    return new AppError(
      'INVALID_ARGS',
      'The cloud service rejected --app-url. Check the archive requirements for the offering.',
      {
        status,
        reason: CLOUD_SESSION_API_REASONS.invalidAppSource.reason,
      },
    );
  }
  if (reason !== 'invalid_request') return genericCreateRejection(status, undefined, body);
  const field = body?.field;
  if (field !== 'device' && field !== 'os') return genericCreateRejection(status, reason, body);
  return new AppError('INVALID_ARGS', `The cloud session API rejected --${field}.`, {
    status,
    reason,
    field,
  });
}

function eligibilityRejection(
  body: Record<string, unknown> | undefined,
  needs: string[] | undefined,
): AppError {
  const status = 422;
  const reason = body?.error;
  switch (reason) {
    case 'device_unavailable':
      return new AppError('COMMAND_FAILED', 'No cloud provider offers that device right now.', {
        status,
        reason,
      });
    case 'idempotency_key_reused':
      return new AppError(
        'COMMAND_FAILED',
        'This cloud request key was used with different options.',
        { status, reason },
      );
    case 'budget_exceeded':
      return budgetExceeded(body);
    case 'cloud_transport_unsupported':
      return new AppError(
        'COMMAND_FAILED',
        'No matching offering uses an attachment transport this CLI can drive.',
        {
          status,
          reason,
          hint: 'Check the offering setup instructions or select another vendor.',
        },
      );
    case 'no_vendor_matches': {
      const capabilities = needs?.length ? ` (${needs.join(', ')})` : '';
      return new AppError('COMMAND_FAILED', `No cloud vendor matches the request${capabilities}.`, {
        status,
        reason,
        needs,
      });
    }
    default:
      return (
        accountLimitRejection(reason, status) ?? genericCreateRejection(status, undefined, body)
      );
  }
}

function accountLimitRejection(reason: unknown, status: 402 | 422): AppError | undefined {
  if (reason !== 'key_budget_exceeded' && reason !== 'account_cap_exceeded') return;
  return new AppError('ACCOUNT_ACTION_REQUIRED', LIMIT_REFUSAL_MESSAGES[reason], {
    status,
    reason,
    hint: LIMIT_HINT,
  });
}

export function budgetCapUnsupported(status: 404 | 405): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'This cloud session API does not support --max-usd. Nothing was started. Run without --max-usd or use a server that supports it.',
    { status, reason: CLOUD_SESSION_API_REASONS.budgetUnsupported.reason },
  );
}

function budgetExceeded(body: Record<string, unknown> | undefined): AppError {
  const maxUsdMicros = readMicroUsd(body?.maxUsdMicros);
  const minimumUsdMicros = readMicroUsd(body?.minimumUsdMicros);
  const needs = minimumUsdMicros
    ? `needs at least ${formatUsdMicros(minimumUsdMicros)}`
    : 'cannot run within the cap';
  const cap = maxUsdMicros ? ` of ${formatUsdMicros(maxUsdMicros)}` : '';
  return new AppError(
    'INVALID_ARGS',
    `The cheapest eligible cloud device ${needs}, above the --max-usd cap${cap}.`,
    {
      status: 422,
      reason: CLOUD_SESSION_API_REASONS.budgetExceeded.reason,
      hint: minimumUsdMicros
        ? `Raise --max-usd to at least ${formatUsdMicros(minimumUsdMicros)} or choose a cheaper device.`
        : 'Raise --max-usd or choose a cheaper device.',
      ...(maxUsdMicros ? { maxUsdMicros } : {}),
      ...(minimumUsdMicros ? { minimumUsdMicros } : {}),
    },
  );
}

function insufficientBalance(body: Record<string, unknown> | undefined, origin: string): AppError {
  const balance = readBalanceShortfall(body, origin);
  return new AppError(
    'ACCOUNT_ACTION_REQUIRED',
    `The cloud balance is too low to start a session.${balance.amounts}`,
    {
      status: 402,
      reason: CLOUD_SESSION_API_REASONS.insufficientBalance.reason,
      hint: accountNextStep([balance.step]),
      ...balance.details,
    },
  );
}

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

function readMicroUsd(value: unknown, { signed = false } = {}): string | undefined {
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

function formatUsdMicros(micros: string): string {
  const negative = micros.startsWith('-');
  const digits = BigInt(negative ? micros.slice(1) : micros);
  const whole = digits / MICROS_PER_USD;
  const fraction = (digits % MICROS_PER_USD)
    .toString()
    .padStart(USD_FRACTION_DIGITS, '0')
    .replace(/0+$/, '');
  return `${negative ? '-' : ''}$${whole}.${fraction.padEnd(2, '0')}`;
}
