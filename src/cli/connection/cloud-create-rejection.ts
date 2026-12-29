// The failure a refused session create reports: a typed refusal for each reason this client knows,
// and otherwise the generic refusal with the server's own sanitized explanation. Amounts in a
// refusal are micro-USD strings, shown as dollars (see cloud-account-blockers.ts).

import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import { isCanonicalPackageName } from '@agent-device/contracts/hosted-attachment';
import {
  cloudRejectionCode,
  readCloudServerText,
  recordCloudServerProse,
} from '../cloud-response.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import { hostedPluginRequiredError } from './cloud-plugin-attachment.ts';
import { clientUpgradeRequired, isClientUpgradeRequired } from './cloud-client-upgrade.ts';
import {
  ACCOUNT_LIMIT_HINT,
  CONCURRENCY_LIMIT_MESSAGE,
  limitRefusalMessage,
  formatUsdMicros,
  readBalanceRefusal,
  readMicroUsd,
} from './cloud-account-blockers.ts';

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
  const account = accountRefusal(status, body, origin, 'session');
  if (account) return account;
  if (status === 422 && reason === CLOUD_ATTACHMENT_REASONS.pluginRequired.reason) {
    return pluginRequiredRejection(body?.requiredPackage, status);
  }
  // The create request withholds credential echoes for every refusal it reads.
  if (status === 422 && isClientUpgradeRequired(body))
    return clientUpgradeRequired(status, body, []);
  if (status === 422) return eligibilityRejection(body, needs);
  if (status === 409 && reason === 'session_not_running') {
    return new AppError('COMMAND_FAILED', 'The cloud session is no longer running.', {
      status,
      reason,
    });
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
  const code = cloudRejectionCode(status);
  const prose = readCloudServerText(body?.message) ?? readCloudServerText(body?.detail);
  const fallback = code === 'UNAUTHORIZED' && !prose ? body?.error : undefined;
  const explanation = prose ?? readCloudServerText(fallback);
  const hint = readCloudServerText(body?.hint);
  const plain = new AppError(code, CREATE_REJECTED_MESSAGE, {
    status,
    ...(reason ? { reason } : {}),
  });
  if (!explanation && !hint) return plain;
  const shown = explanation ? `${CREATE_REJECTED_MESSAGE.slice(0, -1)}: ${explanation}` : null;
  const details = { ...plain.details, ...(hint ? { hint } : {}) };
  const error = new AppError(code, shown ?? CREATE_REJECTED_MESSAGE, details);
  return recordCloudServerProse(error, [body?.message, body?.detail, fallback, body?.hint], plain);
}

function bookingProse(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300 || /\bbearer\b/i.test(value)) return;
  for (const word of value.split(' ')) {
    if (!word) continue;
    if (!/[\p{L}\p{Nd}]/u.test(word)) return;
    if (!/^(?:[\p{L}'’()-]{1,24}|\p{Nd}{1,4})(?:[.,?!;]|\.{3})?$/u.test(word)) return;
  }
  return value.trim() || undefined;
}

type BookingRefusal = (typeof CLOUD_SESSION_API_REASONS)[
  | 'vendorUnavailable'
  | 'appPreloadFailed']['reason'];
const BOOKING_REFUSALS: Record<
  BookingRefusal,
  { fallback: string; step: string; retriable: boolean }
> = {
  vendor_unavailable: {
    fallback: 'A busy device or a provider outage may have prevented the booking.',
    step: 'Run agent-device connect again, or choose another offering with --vendor.',
    retriable: true,
  },
  app_preload_failed: {
    fallback: 'The cloud provider could not preload the app from --app-url.',
    step: 'Check that --app-url serves the app archive, then run agent-device connect again.',
    retriable: false,
  },
};

function bookingWait(seconds: number): string {
  return `Wait ${seconds} s before retrying.`;
}

export class CloudBookingRefused extends AppError {}

export function serverCreateRejection(
  status: number,
  reason: BookingRefusal,
  raw: unknown,
  delay?: number,
): AppError {
  const { fallback, step, retriable } = BOOKING_REFUSALS[reason];
  const retry = delay === undefined ? '' : ' ' + bookingWait(delay);
  const makeError = (text: string) =>
    new CloudBookingRefused('COMMAND_FAILED', `Booking refused (${reason}). ${text}`, {
      status,
      reason,
      ...(delay !== undefined && { retryAfterSeconds: delay }),
      ...(retriable && { retriable }),
      hint: `Nothing was booked.${retry} ${step}`,
    });
  const message = bookingProse(raw);
  const plain = makeError(fallback);
  return message ? recordCloudServerProse(makeError(message), [message], plain) : plain;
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
  // Server prose about a field this client cannot name stays out of the output.
  if (!isRequestField(field)) return genericCreateRejection(status, reason);
  const { flag, hint } = REQUEST_FIELDS[field];
  return new AppError('INVALID_ARGS', `The cloud session API rejected ${flag}.`, {
    status,
    reason,
    field,
    hint,
  });
}

/** The create request fields an `invalid_request` refusal can name, with the flag that sets each. */
const REQUEST_FIELDS = {
  device: { flag: '--device', hint: 'Run connect cloud list to see the offered devices.' },
  os: { flag: '--os', hint: 'Run connect cloud list to see the offered OS versions.' },
  maxMinutes: {
    flag: '--max-minutes',
    hint: 'Pass --max-minutes 5 or more. A bounded cloud session lasts at least 5 minutes.',
  },
} as const;

function isRequestField(field: unknown): field is keyof typeof REQUEST_FIELDS {
  return typeof field === 'string' && Object.hasOwn(REQUEST_FIELDS, field);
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
      return genericCreateRejection(status, undefined, body);
  }
}

/** The refusals that name an account limit or its balance, for a session or a build. */
export function accountRefusal(
  status: number,
  body: Record<string, unknown> | undefined,
  origin: string,
  noun: 'session' | 'build',
): AppError | undefined {
  const reason = body?.error;
  if (
    reason === 'key_budget_exceeded' ||
    reason === 'account_cap_exceeded' ||
    reason === 'member_budget_exceeded'
  )
    return new AppError('ACCOUNT_ACTION_REQUIRED', limitRefusalMessage(reason, noun), {
      status,
      reason,
      hint: ACCOUNT_LIMIT_HINT,
    });
  if (status === 402) return insufficientBalance(body, origin, noun);
  if (status === 429 && reason === 'concurrency_limit') {
    const message = `${CONCURRENCY_LIMIT_MESSAGE} Disconnect one, then try again.`;
    return new AppError('COMMAND_FAILED', message, { status, reason });
  }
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

function insufficientBalance(
  body: Record<string, unknown> | undefined,
  origin: string,
  noun: string,
): AppError {
  const balance = readBalanceRefusal(body, origin);
  return new AppError(
    'ACCOUNT_ACTION_REQUIRED',
    `The cloud balance is too low to start a ${noun}.${balance.amounts}`,
    {
      status: 402,
      reason: CLOUD_SESSION_API_REASONS.insufficientBalance.reason,
      hint: balance.hint,
      ...balance.details,
    },
  );
}
