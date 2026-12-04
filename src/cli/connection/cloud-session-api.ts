import { AppError, CLOUD_ATTACHMENT_REASONS, type ReasonTable } from '@agent-device/kernel/errors';
import type { CliFlags } from '@agent-device/contracts/command';
import { sleep } from '@agent-device/host-kit/retry';
import type { ConnectBudget } from './hosted-readiness.ts';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import {
  startCloudConnectProgress,
  writeConnectProgress,
  type CloudAllocationProgress,
  type CloudConnectProgress,
} from './cloud-connect-progress.ts';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import { isCanonicalPackageName } from '@agent-device/contracts/hosted-attachment';
import { hostedPluginRequiredError } from './cloud-plugin-attachment.ts';
import {
  exposesAttachmentCredential,
  isCredentialEndpoint,
  isUsablePluginAttachment,
  parseCloudAttachment,
  readScopedToken,
  type CloudAccept,
  type CloudAttachment,
} from './cloud-attachment-schema.ts';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  readBoundedCloudJson,
  containsCloudCredential,
  cloudUrlContainsCredential,
  fetchCloudApi,
  isCloudTextArray,
  isUnexpectedCloudApiAnswer,
  readCloudJsonResponse,
  readCloudServerText,
  recordCloudServerProse,
  requireCloudApiAnswer,
  unexpectedCloudApiAnswer,
  withholdRevealingProse,
} from '../cloud-response.ts';
import { CLOUD_SETUP_REASONS, setupRequired } from './cloud-setup-required.ts';
import { cloudSessionLabel, type CloudReceiptDevice } from './cloud-session-labels.ts';
export const CLOUD_SESSION_API_REASONS = {
  // The app URL is not a valid HTTPS archive reference.
  appUrlFormat: { reason: 'cloud_invalid_app_url', commands: ['connect'] },
  // The cloud API or offering cannot preload an app from a URL.
  appSourceUnsupported: { reason: 'app_source_unsupported', commands: ['connect'] },
  // The cloud refused the app URL for the selected offering.
  invalidAppSource: { reason: 'invalid_app_source', commands: ['connect'] },
  // The cloud provider could not preload the app before the session started.
  appPreloadFailed: { reason: 'app_preload_failed', commands: ['connect'] },
  // The spend cap is not a positive decimal in micro-USD precision.
  budgetFormat: { reason: 'cloud_invalid_max_usd', commands: ['connect'] },
  // The cloud API has no route that can enforce a spend cap.
  budgetUnsupported: { reason: 'budget_cap_unsupported', commands: ['connect'] },
  // The requested spend cap cannot cover the cost to start the session.
  budgetExceeded: { reason: 'budget_exceeded', commands: ['connect'] },
  // The account balance cannot cover the cost to start the session.
  insufficientBalance: { reason: 'insufficient_balance', commands: ['connect'] },
  // The cloud service rate limited session starts for longer than the connect budget allows.
  rateLimited: { reason: 'rate_limited', commands: ['connect'] },
  // The cloud session uses an attachment transport this CLI cannot drive.
  transportUnsupported: { reason: 'cloud_transport_unsupported', commands: ['connect'] },
  // The cloud API returned an invalid session response.
  invalidSession: { reason: 'cloud_session_invalid', commands: ['connect'] },
  // The hosted broker could not find the session for the current credential.
  sessionNotFound: { reason: 'cloud_session_not_found', commands: ['disconnect', 'connect'] },
} as const satisfies ReasonTable<'cloud sessions'>;

type CloudAccess = {
  cloudBaseUrl: string;
  accessToken: string;
  credentials?: ReadonlySet<string>;
};

export type CreatedCloudSession = {
  binding: Omit<CloudSessionBinding, 'generation'>;
  attachment: CloudAttachment;
  viewerUrl?: string;
  fallbackFrom?: string[];
};

const READINESS_RECEIPT_TIMEOUT_MS = 2_000;

const SESSIONS_PATH = '/v1/sessions';
const PRELOADED_SESSIONS_PATH = '/v1/sessions/preloaded';
const BOUNDED_SESSIONS_PATH = '/v1/sessions/bounded';
const MAX_USD_WHOLE_DIGITS = 13;
const USD_FRACTION_DIGITS = 6;
const MICROS_PER_USD = 10n ** BigInt(USD_FRACTION_DIGITS);
const MAX_USD_PATTERN = new RegExp(
  `^(0|[1-9]\\d{0,${MAX_USD_WHOLE_DIGITS - 1}})(?:\\.(\\d{1,${USD_FRACTION_DIGITS}}))?$`,
);
// Cloud responses may carry any amount as wide as the widest --max-usd cap.
const MICRO_USD_PATTERN = new RegExp(`^\\d{1,${MAX_USD_WHOLE_DIGITS + USD_FRACTION_DIGITS}}$`);
const TOP_UP_URL_PATTERN = /^[!-~]{1,2048}$/;
const LIMIT_HINT = 'Raise the limit in the dashboard or wait for the next month.';
const LIMIT_REFUSAL_MESSAGES = {
  key_budget_exceeded: 'This API key reached its spending limit, so no session was started.',
  account_cap_exceeded: 'The account reached its spending cap, so no session was started.',
} as const;
// Long enough for the broker's longest provider allocation; a response lost past it is replayed.
const CREATE_REQUEST_TIMEOUT_MS = 125_000;
const CREATE_RETRY_INTERVAL_MS = 2_000;
const PROGRESS_REQUEST_TIMEOUT_MS = 1_500;
const RETRY_CREATION = Symbol('retry cloud session creation');
// The largest create or attach answer the client reads; a larger one is refused while it streams.
export const MAX_SESSION_RESPONSE_BYTES = 256 * 1024;
const CREATE_REJECTED_MESSAGE = 'Cloud session API could not create a session.';

export function readCloudSessionRequest(
  flags: CliFlags,
  accepts: readonly CloudAccept[] = ['agent-device-daemon'],
) {
  if (flags.platform !== 'ios' && flags.platform !== 'android') {
    throw new AppError('INVALID_ARGS', 'connect cloud requires --platform ios or android.');
  }
  const needs = flags.needs?.split(',').map((capability) => capability.trim());
  if (needs?.some((capability) => !capability)) {
    throw new AppError('INVALID_ARGS', '--needs requires a comma-separated list of capabilities.');
  }
  const device = flags.device?.trim();
  const os = flags.osVersion?.trim();
  if (flags.vendor !== undefined && !flags.vendor.trim()) {
    throw new AppError('INVALID_ARGS', '--vendor requires a catalog ID.');
  }
  return {
    platform: flags.platform,
    vendor: flags.vendor?.trim(),
    accepts,
    maxMinutes: flags.maxMinutes,
    ...(flags.maxUsd !== undefined ? { maxUsdMicros: parseMaxUsdMicros(flags.maxUsd) } : {}),
    ...(flags.appUrl !== undefined ? { app: parseCloudAppSource(flags.appUrl) } : {}),
    ...(needs ? { needs } : {}),
    ...(device ? { device } : {}),
    ...(os ? { os: qualifyCloudOs(os, flags.platform) } : {}),
  };
}

function parseCloudAppSource(value: string): { url: string } {
  const maxLength = 2048;
  const url =
    value.length <= maxLength &&
    /^https:\/\/[^/@]+(?:\/|$)/i.test(value) &&
    /^[!-~]+$/.test(value) &&
    !/[\\?#]/.test(value)
      ? URL.parse(value)
      : null;
  if (!url || url.href.length > maxLength || url.username || url.password) {
    throw new AppError(
      'INVALID_ARGS',
      '--app-url requires an HTTPS archive URL of at most 2048 characters after URL encoding, without spaces, backslashes, credentials, a query, or a fragment.',
      { reason: CLOUD_SESSION_API_REASONS.appUrlFormat.reason },
    );
  }
  return { url: url.href };
}

// A positive plain decimal of at most six fractional digits, as integer micro-USD in a string.
export function parseMaxUsdMicros(value: string): string {
  const match = MAX_USD_PATTERN.exec(value);
  const micros = match
    ? BigInt(match[1]!) * MICROS_PER_USD + BigInt((match[2] ?? '').padEnd(USD_FRACTION_DIGITS, '0'))
    : 0n;
  if (micros <= 0n) {
    throw new AppError(
      'INVALID_ARGS',
      `--max-usd requires a positive amount in USD, such as 0.50, with at most ${USD_FRACTION_DIGITS} decimal places.`,
      { reason: CLOUD_SESSION_API_REASONS.budgetFormat.reason },
    );
  }
  return micros.toString();
}

// A bare major such as `26` becomes `iOS 26`; any other value reaches the server as given.
function qualifyCloudOs(os: string, platform: 'ios' | 'android'): string {
  return /^\d+$/.test(os) ? `${platform === 'ios' ? 'iOS' : 'Android'} ${os}` : os;
}

export type CloudSessionRequest = ReturnType<typeof readCloudSessionRequest>;

type CloudCreateAttempt = {
  key: string;
  /** The connection's session name. The cloud API receives it only as a safe label. */
  sessionName?: string;
  observeId: (id: string) => void;
  observeInitialRejection?: () => void;
};

export async function createCloudSession(
  access: CloudAccess,
  request: CloudSessionRequest,
  attempt: CloudCreateAttempt,
  budget: ConnectBudget,
): Promise<CreatedCloudSession> {
  const archiveUrl = request.app?.url;
  if (archiveUrl) {
    registerDiagnosticSensitiveValue(archiveUrl);
    registerDiagnosticSensitiveValue(encodeURIComponent(archiveUrl));
  }
  const progress = startCloudConnectProgress(budget, (signal) =>
    readCloudAllocationProgress(access, attempt.key, signal),
  );
  const record = await postCloudSession(access, request, attempt, budget, progress).finally(
    progress.stop,
  );
  const session = parseCloudSession(record.body, record.id, access, request);
  if (
    archiveUrl &&
    (containsCloudCredential(session, [archiveUrl]) ||
      exposesAttachmentCredential(session.attachment, [archiveUrl]) ||
      (session.viewerUrl && cloudUrlContainsCredential(session.viewerUrl, [archiveUrl])))
  )
    throw invalidSession();
  return session;
}

export async function lookupCloudSession(
  access: CloudAccess,
  key: string,
): Promise<{ id: string; active: boolean } | undefined> {
  const response = await fetchCloudSessionStatus(access, key, AbortSignal.timeout(30_000));
  if (response.status === 404) {
    const body = asCloudRecord(
      await response
        .clone()
        .json()
        .catch(() => undefined),
    );
    if (body?.error === 'not_found') {
      await response.body?.cancel();
      return undefined;
    }
  }
  const body = asCloudRecord(
    await readCloudJsonResponse(response, {
      origin: access.cloudBaseUrl,
      rejectedMessage: 'Cloud session API could not look up the session.',
    }),
  );
  if (!body || !isSessionId(body.id)) throw invalidSession();
  assertSafeAllocationId(body.id, access, body);
  switch (body.state) {
    case 'running':
    case 'allocating':
    case 'ending':
      return { id: body.id, active: true };
    case 'failed':
    case 'settled':
      return { id: body.id, active: false };
    default:
      throw invalidSession();
  }
}

function fetchCloudSessionStatus(access: CloudAccess, key: string, signal: AbortSignal) {
  const query = new URLSearchParams({ idempotencyKey: key });
  return fetchCloudApi(new URL(`${SESSIONS_PATH}?${query}`, access.cloudBaseUrl), {
    method: 'GET',
    headers: { authorization: `Bearer ${access.accessToken}` },
    signal,
  });
}

async function readCloudAllocationProgress(
  access: CloudAccess,
  key: string,
  signal: AbortSignal,
): Promise<CloudAllocationProgress | undefined> {
  const response = await fetchCloudSessionStatus(
    access,
    key,
    AbortSignal.any([signal, AbortSignal.timeout(PROGRESS_REQUEST_TIMEOUT_MS)]),
  );
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  const body = asCloudRecord(await response.json());
  switch (body?.state) {
    case 'running':
    case 'ending':
    case 'failed':
    case 'settled':
      return { kind: 'settled' };
    case 'allocating':
      return { kind: 'allocating', deadlineAt: readSafeProgressDeadline(body, access.accessToken) };
    default:
      return undefined;
  }
}

function readSafeProgressDeadline(body: Record<string, unknown>, accessToken: string) {
  const deadline = canonicalCloudTimestamp(body.deadlineAt);
  if (!deadline) return;
  const credentials = [
    accessToken,
    readScopedToken(body.attach, true),
    readScopedToken(body.attach, false),
  ].filter((token): token is string => Boolean(token));
  if (!containsCloudCredential([body.deadlineAt, deadline], credentials)) return deadline;
}

type CreatedResponse = { kind: 'created'; id: string; body: Record<string, unknown> };

async function postCloudSession(
  access: CloudAccess,
  request: CloudSessionRequest,
  attempt: CloudCreateAttempt,
  budget: ConnectBudget,
  progress: CloudConnectProgress,
): Promise<CreatedResponse> {
  const route = request.app
    ? PRELOADED_SESSIONS_PATH
    : request.maxUsdMicros === undefined
      ? SESSIONS_PATH
      : BOUNDED_SESSIONS_PATH;
  const url = new URL(route, access.cloudBaseUrl);
  const headers = {
    authorization: `Bearer ${access.accessToken}`,
    'content-type': 'application/json',
    'Idempotency-Key': attempt.key,
  };
  const body = JSON.stringify({ ...request, ...cloudSessionLabel(attempt.sessionName) });
  const credentials = [
    access.accessToken,
    ...(access.credentials ?? []),
    ...(request.app ? [request.app.url, encodeURIComponent(request.app.url)] : []),
  ];
  let observeInitialRejection = attempt.observeInitialRejection;
  let rateLimited = false;
  // Each create waits up to its cap within the budget. A lost response is replayed with the same key.
  for (;;) {
    budget.assertOpen('allocation');
    const requestCap = new AbortController();
    const cap = Math.max(1, Math.min(CREATE_REQUEST_TIMEOUT_MS, budget.remainingMs()));
    const timer = setTimeout(() => requestCap.abort(), cap);
    progress.resume();
    const value = await requestCreateResponse(
      url,
      {
        method: 'POST',
        redirect: 'manual',
        headers,
        body,
        signal: AbortSignal.any([budget.signal, requestCap.signal]),
      },
      request.needs,
      credentials,
      observeInitialRejection,
    ).finally(() => clearTimeout(timer));
    observeInitialRejection = undefined;
    const created = observeCreateResponse(value, access, attempt);
    if (created) return created;
    rateLimited = await waitBeforeReplay(value, budget, progress, rateLimited);
  }
}

/** Waits before the next create. Returns whether the last answer was a rate limit. */
async function waitBeforeReplay(
  value: CreateAnswer,
  budget: ConnectBudget,
  progress: CloudConnectProgress,
  wasRateLimited: boolean,
): Promise<boolean> {
  if (value !== RETRY_CREATION && value.kind === 'rate_limited') {
    progress.pause();
    await waitOutRateLimit(value.retryAfterMs, budget, !wasRateLimited);
    return true;
  }
  const wait = Math.min(CREATE_RETRY_INTERVAL_MS, budget.remainingMs());
  if (wait > 0) await sleep(wait, budget.signal).catch(() => undefined);
  return false;
}

/** Waits before the next create, or fails at once when the wait does not fit in the budget. */
async function waitOutRateLimit(
  retryAfterMs: bigint,
  budget: ConnectBudget,
  announce: boolean,
): Promise<void> {
  const minimumMs = BigInt(CREATE_RETRY_INTERVAL_MS);
  const delayMs = retryAfterMs > minimumMs ? retryAfterMs : minimumMs;
  // A wait that takes all of the remaining budget leaves no time for another create.
  if (delayMs >= BigInt(budget.remainingMs())) {
    throw new AppError(
      'COMMAND_FAILED',
      `The cloud service is rate limiting session starts. Try again in ${delayMs / 1_000n} s.`,
      { status: 429, reason: CLOUD_SESSION_API_REASONS.rateLimited.reason, stage: 'allocation' },
    );
  }
  if (announce) writeConnectProgress('waiting on rate limit', budget);
  await sleep(Number(delayMs), budget.signal);
}

// Only whole seconds count. An HTTP date or any other value leaves the default retry interval.
// The value stays a bigint so a huge delay never reaches a timer.
function readRetryAfterMs(value: string | null): bigint {
  return value && /^\d+$/.test(value) ? BigInt(value) * 1_000n : 0n;
}

function observeCreateResponse(
  value: CreateAnswer,
  access: CloudAccess,
  attempt: CloudCreateAttempt,
): CreatedResponse | undefined {
  if (value === RETRY_CREATION || value.kind === 'rate_limited') return undefined;
  const created = value.kind === 'created' ? value : undefined;
  assertSafeAllocationId(value.id, access, created?.body);
  attempt.observeId(value.id);
  return created;
}

export function assertSafeAllocationId(
  id: string,
  access: CloudAccess,
  body?: Record<string, unknown>,
): void {
  const credentials = [
    access.accessToken,
    ...(access.credentials ?? []),
    readScopedToken(body?.attach, false),
    readScopedToken(body?.attach, true),
  ].filter((value): value is string => value !== undefined);
  if (containsCloudCredential(id, credentials)) throw invalidSession();
}

function isInitialCreateRejection(error: unknown): boolean {
  // An answer that is not the cloud API's can replace a successful one, so it rejects nothing.
  if (!(error instanceof AppError) || isUnexpectedCloudApiAnswer(error)) return false;
  const status = error.details?.status;
  return (
    status === 404 ||
    status === 405 ||
    (status !== 409 && status !== 429 && isDefinitiveCloudCreateRejection(error))
  );
}

type CreateResponse = CreatedResponse | { kind: 'allocating'; id: string };
type CreateAnswer =
  | CreateResponse
  | { kind: 'rate_limited'; retryAfterMs: bigint }
  | typeof RETRY_CREATION;

async function requestCreateResponse(
  url: URL,
  init: RequestInit,
  needs: string[] | undefined,
  credentials: readonly string[],
  observeInitialRejection: (() => void) | undefined,
): Promise<CreateAnswer> {
  try {
    const response = requireCloudApiAnswer(await fetch(url, init), url.origin);
    return await readCreateResponse(response, needs, url);
  } catch (error) {
    if (!(error instanceof AppError)) return RETRY_CREATION;
    const shown = withholdRevealingProse(error, credentials);
    if (containsCloudCredential([shown.message, shown.details], credentials))
      throw invalidSession();
    if (observeInitialRejection && isInitialCreateRejection(shown)) observeInitialRejection();
    throw shown;
  }
}

async function readCreateResponse(
  response: Response,
  needs: string[] | undefined,
  url: URL,
): Promise<CreateAnswer> {
  const { status } = response;
  if (status === 502 && url.pathname === PRELOADED_SESSIONS_PATH) {
    const body = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
    if (body?.error === CLOUD_SESSION_API_REASONS.appPreloadFailed.reason) {
      throw new AppError(
        'COMMAND_FAILED',
        'The cloud provider could not preload the app from --app-url.',
        {
          status,
          reason: CLOUD_SESSION_API_REASONS.appPreloadFailed.reason,
        },
      );
    }
    return RETRY_CREATION;
  }
  if (status >= 500) {
    await response.body?.cancel();
    return RETRY_CREATION;
  }
  if (status === 404 || status === 405) {
    await response.body?.cancel().catch(() => undefined);
    if (url.pathname === SESSIONS_PATH) throw genericCreateRejection(status);
    throw url.pathname === PRELOADED_SESSIONS_PATH
      ? appSourceUnsupported(status)
      : budgetCapUnsupported(status);
  }
  if (isCreateRejectionStatus(status))
    return readCreateRefusal(response, status, needs, url.origin);
  const body = asCloudRecord(
    await readCloudJsonResponse(response, {
      origin: url.origin,
      rejectedMessage: CREATE_REJECTED_MESSAGE,
      maxBytes: MAX_SESSION_RESPONSE_BYTES,
      classifyRejectedBody: (parsed) =>
        status === 403 ? setupRequired(parsed, url.origin) : undefined,
    }),
  );
  if (!body || !isSessionId(body.id)) throw invalidSession();
  return { kind: 'created', id: body.id, body };
}

async function readCreateRefusal(
  response: Response,
  status: 400 | 402 | 409 | 422 | 429,
  needs: string[] | undefined,
  origin: string,
): Promise<CreateAnswer> {
  const body = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
  if (status === 409 && body?.error === 'allocation_in_progress') {
    return isSessionId(body.id) ? { kind: 'allocating', id: body.id } : RETRY_CREATION;
  }
  if (status === 429 && body?.error === CLOUD_SESSION_API_REASONS.rateLimited.reason) {
    const retryAfterMs = readRetryAfterMs(response.headers.get('retry-after'));
    return { kind: 'rate_limited', retryAfterMs };
  }
  throw parseCreateRejection(status, body, needs, origin);
}

function isCreateRejectionStatus(status: number): status is 400 | 402 | 409 | 422 | 429 {
  return [400, 402, 409, 422, 429].includes(status);
}

export function isDefinitiveCloudCreateRejection(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const { status, reason } = error.details ?? {};
  return (
    status === 400 ||
    status === 402 ||
    status === 422 ||
    status === 429 ||
    reason === CLOUD_SETUP_REASONS.setupRequired.reason ||
    reason === CLOUD_SESSION_API_REASONS.budgetUnsupported.reason ||
    reason === CLOUD_SESSION_API_REASONS.appSourceUnsupported.reason ||
    reason === CLOUD_SESSION_API_REASONS.appPreloadFailed.reason ||
    (status === 409 && reason === 'session_not_running')
  );
}

export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

/** A refused explicit offering that needs a plugin this client did not offer. */
function pluginRequiredRejection(requiredPackage: unknown, status: number): AppError {
  const plugin = isCanonicalPackageName(requiredPackage) ? requiredPackage : undefined;
  if (!plugin) return genericCreateRejection(status);
  // A refused create booked nothing, so no disconnect is needed.
  const error = hostedPluginRequiredError(plugin, false);
  error.details = { ...error.details, status };
  return error;
}

function parseCreateRejection(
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

/** A refusal with no reason this client knows still carries the server's own explanation. */
function genericCreateRejection(
  status: number,
  reason?: 'invalid_request',
  body?: Record<string, unknown>,
): AppError {
  const explanation = readCloudServerText(body?.message) ?? readCloudServerText(body?.detail);
  const hint = readCloudServerText(body?.hint);
  const plain = new AppError('COMMAND_FAILED', CREATE_REJECTED_MESSAGE, {
    status,
    ...(reason ? { reason } : {}),
  });
  if (!explanation && !hint) return plain;
  const shown = explanation ? `${CREATE_REJECTED_MESSAGE.slice(0, -1)}: ${explanation}` : null;
  const details = { ...plain.details, ...(hint ? { hint } : {}) };
  const error = new AppError('COMMAND_FAILED', shown ?? CREATE_REJECTED_MESSAGE, details);
  return recordCloudServerProse(error, [body?.message, body?.detail, body?.hint], plain);
}

function appSourceUnsupported(status: 400 | 404 | 405): AppError {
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
  return new AppError('INVALID_ARGS', LIMIT_REFUSAL_MESSAGES[reason], {
    status,
    reason,
    hint: LIMIT_HINT,
  });
}

function budgetCapUnsupported(status: 404 | 405): AppError {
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
  const requiredUsdMicros = readMicroUsd(body?.requiredUsdMicros);
  const availableUsdMicros = readMicroUsd(body?.availableUsdMicros, { signed: true });
  const shortfallUsdMicros = readMicroUsd(body?.shortfallUsdMicros);
  const topUpUrl = readTopUpUrl(body?.topUpUrl, origin);
  const amounts =
    requiredUsdMicros && availableUsdMicros
      ? ` It needs at least ${formatUsdMicros(requiredUsdMicros)} and the balance is ${formatUsdMicros(availableUsdMicros)}${shortfallUsdMicros ? ` (short by ${formatUsdMicros(shortfallUsdMicros)})` : ''}.`
      : '';
  const topUp = shortfallUsdMicros
    ? `Top up the balance (needs ${formatUsdMicros(shortfallUsdMicros)} more).`
    : 'Top up the balance.';
  return new AppError(
    'INVALID_ARGS',
    `The cloud balance is too low to start a session.${amounts}`,
    {
      status: 402,
      reason: CLOUD_SESSION_API_REASONS.insufficientBalance.reason,
      hint: topUpUrl ? `${topUp}\nTop up at ${topUpUrl}` : topUp,
      ...(requiredUsdMicros ? { requiredUsdMicros } : {}),
      ...(availableUsdMicros ? { availableUsdMicros } : {}),
      ...(shortfallUsdMicros ? { shortfallUsdMicros } : {}),
      ...(topUpUrl ? { topUpUrl } : {}),
    },
  );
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

export type ReadinessReceiptOutcome = 'accepted' | 'rejected' | 'unconfirmed';

/**
 * Reports one readiness observation with the original create key. 204 accepts it, also on replay;
 * 404, 409 and 422 reject it for good. Any other answer leaves the receipt for a later attempt.
 */
export async function postCloudReadinessReceipt(
  access: CloudAccess,
  id: string,
  key: string,
  elapsedMs: number | null,
  device?: CloudReceiptDevice,
): Promise<ReadinessReceiptOutcome> {
  if (!isSessionId(id)) throw invalidSession();
  assertSafeAllocationId(id, access);
  try {
    const response = await fetchCloudApi(
      new URL(`${SESSIONS_PATH}/${id}/readiness`, access.cloudBaseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access.accessToken}`,
          'content-type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ elapsedMs, ...(device ? { device } : {}) }),
        signal: AbortSignal.timeout(READINESS_RECEIPT_TIMEOUT_MS),
      },
    );
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 204 || response.status === 200) return 'accepted';
    if ([404, 409, 422].includes(response.status)) return 'rejected';
    return 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

export async function deleteCloudSession(access: CloudAccess, id: string): Promise<void> {
  if (!isSessionId(id)) throw invalidSession();
  assertSafeAllocationId(id, access);
  const url = new URL(`${SESSIONS_PATH}/${id}`, access.cloudBaseUrl);
  const response = await fetchCloudRelease(url, access, 'DELETE');
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError('COMMAND_FAILED', 'The hosted broker could not find the session.', {
      reason: CLOUD_SESSION_API_REASONS.sessionNotFound.reason,
      status: response.status,
      hint: 'Check the session under the owning account and retry agent-device disconnect.',
    });
  }
  const rejectedMessage = 'Cloud session API could not end the session.';
  try {
    if (response.ok) return await confirmCloudRelease(response, url, id);
    if (response.status === 409 && (await cloudSessionIsTerminal(url, access, id))) return;
    await readCloudJsonResponse(response, { origin: url.origin, rejectedMessage });
  } catch (error) {
    if (error instanceof AppError) {
      error.details = { ...error.details, status: response.status };
      throw error;
    }
    throw new AppError('COMMAND_FAILED', rejectedMessage, { status: response.status }, error);
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

export function fetchCloudRelease(
  url: URL,
  access: CloudAccess,
  method: 'DELETE' | 'GET',
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(30_000);
  return fetchCloudApi(url, {
    method,
    headers: { authorization: `Bearer ${access.accessToken}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

/** A 202 or 204 without a body confirms a release. Any other success must name the ended session. */
async function confirmCloudRelease(response: Response, url: URL, id: string): Promise<void> {
  const { status } = response;
  const text = await response.text();
  if (!text && (status === 202 || status === 204)) return;
  if (!isEndedSession(parseJson(text), id)) throw unexpectedCloudApiAnswer(url.origin, status);
}

async function cloudSessionIsTerminal(url: URL, access: CloudAccess, id: string): Promise<boolean> {
  const response = await fetchCloudRelease(url, access, 'GET');
  const body = parseJson(await response.text());
  return response.ok && isEndedSession(body, id);
}

/** The value of a JSON text, or `undefined` for a text that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isEndedSession(value: unknown, id: string): boolean {
  const body = asCloudRecord(value);
  return body?.id === id && (body.state === 'failed' || body.state === 'settled');
}

function parseCloudSession(
  record: Record<string, unknown>,
  id: string,
  access: CloudAccess,
  request: ReturnType<typeof readCloudSessionRequest>,
): CreatedCloudSession {
  const { vendor, transport, platform, viewerUrl, fallbackFrom } = record;
  const deadlineAt = canonicalCloudTimestamp(record.deadlineAt);
  const kind = transport ?? asCloudRecord(record.attach)?.kind;
  const plugin = asCloudRecord(record.attach)?.plugin;
  if (!request.accepts.some((accept) => acceptMatches(accept, kind, plugin))) {
    throw new AppError(
      'COMMAND_FAILED',
      'The cloud session uses an unsupported attachment transport.',
      {
        reason: CLOUD_SESSION_API_REASONS.transportUnsupported.reason,
      },
    );
  }
  const attachment = parseCloudAttachment(record.attach, transport);
  if (
    !attachment ||
    (platform !== 'ios' && platform !== 'android') ||
    platform !== request.platform ||
    !isPublicCatalogId(vendor) ||
    (request.vendor && vendor !== request.vendor) ||
    !deadlineAt ||
    (viewerUrl !== undefined && !isCredentialEndpoint(viewerUrl)) ||
    (attachment.kind === 'plugin' &&
      !isUsablePluginAttachment(attachment, {
        id,
        platform,
        baseUrl: access.cloudBaseUrl,
        deadlineAt,
      }))
  ) {
    throw invalidSession();
  }
  // A viewer link can carry its own credential, so no diagnostic may repeat it.
  if (viewerUrl !== undefined) registerDiagnosticSensitiveValue(viewerUrl);
  const safeViewerUrl = readSafeCloudViewer(attachment, access, {
    vendor,
    fallbackFrom,
    viewerUrl,
    deadlineAt,
    receivedDeadline: record.deadlineAt,
  });
  return {
    binding: {
      id,
      baseUrl: access.cloudBaseUrl,
      vendor,
      ...(attachment.kind === 'plugin'
        ? { transport: 'plugin' as const, plugin: attachment.plugin }
        : { transport: attachment.kind }),
      deadlineAt,
      viewerAvailable: safeViewerUrl !== undefined,
    },
    attachment,
    viewerUrl: safeViewerUrl,
    fallbackFrom: readFallbackFrom(fallbackFrom),
  };
}

function acceptMatches(accept: CloudAccept, kind: unknown, plugin: unknown): boolean {
  return typeof accept === 'string'
    ? accept === kind
    : kind === accept.kind && plugin === accept.plugin;
}

function readFallbackFrom(value: unknown): string[] | undefined {
  if (isCloudTextArray(value) && value.length && value.every(isPublicCatalogId)) return value;
}

function readSafeCloudViewer(
  attachment: CloudAttachment,
  access: CloudAccess,
  display: {
    vendor: string;
    fallbackFrom: unknown;
    viewerUrl?: string;
    deadlineAt: string;
    receivedDeadline: unknown;
  },
): string | undefined {
  const accountToken = access.accessToken;
  const scopedToken =
    attachment.kind === 'agent-device-daemon' ? attachment.daemonAuthToken : attachment.token;
  const credentials = [accountToken, scopedToken];
  if (
    exposesAttachmentCredential(attachment, [accountToken, ...(access.credentials ?? [])]) ||
    containsCloudCredential(
      [display.vendor, display.fallbackFrom, display.deadlineAt, display.receivedDeadline],
      credentials,
    ) ||
    (display.viewerUrl &&
      cloudUrlContainsCredential(display.viewerUrl, [accountToken, ...(access.credentials ?? [])]))
  )
    throw invalidSession();
  return display.viewerUrl && !cloudUrlContainsCredential(display.viewerUrl, [scopedToken])
    ? display.viewerUrl
    : undefined;
}

function isPublicCatalogId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
}

export function invalidSession(): AppError {
  return new AppError('COMMAND_FAILED', 'Cloud session API returned an invalid session.', {
    reason: CLOUD_SESSION_API_REASONS.invalidSession.reason,
  });
}
