import { isCloudPlatform, type CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { readCloudGrant, type CloudGrant } from './cloud-grant.ts';
import {
  chargeSettled,
  checkStopError,
  CloudStopPending,
  pendingCharge,
  readCloudCharge,
  settleCloudSession,
  stopSettled,
  type CloudSessionObservation,
} from './cloud-session-charge.ts';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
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
import {
  endAttachmentByDeadline,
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
  readResponseText,
  requireCloudApiAnswer,
  unexpectedCloudApiAnswer,
  withholdRevealingProse,
} from '../cloud-response.ts';
import { CLOUD_SETUP_REASONS, setupRequired } from './cloud-setup-required.ts';
import { cloudSessionLabel, type CloudReceiptDevice } from './cloud-session-labels.ts';
import type { ReceiptTiming } from './connect-timings.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import {
  appSourceUnsupported,
  budgetCapUnsupported,
  CREATE_REJECTED_MESSAGE,
  genericCreateRejection,
  parseCreateRejection,
  serverCreateRejection,
} from './cloud-create-rejection.ts';
import {
  MAX_RETRY_AFTER_SECONDS,
  MAX_USD_WHOLE_DIGITS,
  MICROS_PER_USD,
  USD_FRACTION_DIGITS,
} from './cloud-account-blockers.ts';

type CloudAccess = {
  cloudBaseUrl: string;
  accessToken: string;
  credentials?: ReadonlySet<string>;
};

export type CreatedCloudSession = CloudGrant & {
  binding: Omit<CloudSessionBinding, 'generation'>;
  attachment: CloudAttachment;
  viewerUrl?: string;
  fallbackFrom?: string[];
};

const READINESS_RECEIPT_TIMEOUT_MS = 2_000;

const SESSIONS_PATH = '/v1/sessions';
const PRELOADED_SESSIONS_PATH = '/v1/sessions/preloaded';
const BOUNDED_SESSIONS_PATH = '/v1/sessions/bounded';
const MAX_USD_PATTERN = new RegExp(
  `^(0|[1-9]\\d{0,${MAX_USD_WHOLE_DIGITS - 1}})(?:\\.(\\d{1,${USD_FRACTION_DIGITS}}))?$`,
);
// Long enough for the broker's longest provider allocation; a response lost past it is replayed.
const CREATE_REQUEST_TIMEOUT_MS = 125_000;
const CREATE_RETRY_INTERVAL_MS = 2_000;
const PROGRESS_REQUEST_TIMEOUT_MS = 1_500;
const RETRY_CREATION = Symbol('retry cloud session creation');
// The largest create or attach answer the client reads; a larger one is refused while it streams.
export const MAX_SESSION_RESPONSE_BYTES = 256 * 1024;

export function assertCloudPlatform(platform: unknown): asserts platform is CloudPlatform {
  if (!isCloudPlatform(platform)) {
    throw new AppError(
      'INVALID_ARGS',
      'connect cloud requires --platform ios, android or harmonyos.',
    );
  }
}

export function readCloudSessionRequest(
  flags: CliFlags,
  accepts: readonly CloudAccept[] = ['agent-device-daemon'],
) {
  assertCloudPlatform(flags.platform);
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

// A plain decimal of at most six fractional digits, as integer micro-USD in a string. Only a build
// accepts 0, which approves a build that costs nothing.
export function parseMaxUsdMicros(value: string, { zero = false } = {}): string {
  const match = MAX_USD_PATTERN.exec(value);
  const micros = match
    ? BigInt(match[1]!) * MICROS_PER_USD + BigInt((match[2] ?? '').padEnd(USD_FRACTION_DIGITS, '0'))
    : -1n;
  if (micros < 0n || (micros === 0n && !zero)) {
    throw new AppError(
      'INVALID_ARGS',
      `--max-usd requires a positive amount in USD, such as 0.50, with at most ${USD_FRACTION_DIGITS} decimal places.`,
      { reason: CLOUD_SESSION_API_REASONS.budgetFormat.reason },
    );
  }
  return micros.toString();
}

const HARMONY_OS_NAMES = new Map([
  ['6', 'HarmonyOS 6.0'],
  ['7', 'OpenHarmony 7.0'],
]);

// A bare major such as `26` becomes `iOS 26`; any other value reaches the server as given.
function qualifyCloudOs(os: string, platform: CloudPlatform): string {
  if (platform === 'harmonyos') return HARMONY_OS_NAMES.get(os.replace(/\.0$/, '')) ?? os;
  return /^\d+$/.test(os) ? `${platform === 'ios' ? 'iOS' : 'Android'} ${os}` : os;
}

export type CloudSessionRequest = ReturnType<typeof readCloudSessionRequest>;

type CloudCreateAttempt = {
  key: string;
  /** The connection's session name. The cloud API receives it only as a safe label. */
  sessionName?: string;
  observeId: (id: string) => void;
  observeInitialRejection?: () => void;
  /** A lost or interrupted POST can still allocate, even if a replay is refused. */
  observeUncertainPost?: () => void;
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
): Promise<CloudSessionObservation | undefined> {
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
  return observeSession(body, body.id, access, null) ?? throwInvalidSession();
}

function throwInvalidSession(): never {
  throw invalidSession();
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
    // Only this POST can be ruled out by its headers. A lost earlier POST stays uncertain.
    let observeUncertainPost = attempt.observeUncertainPost;
    const response = requestCreateResponse(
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
      () => {
        observeUncertainPost = undefined;
      },
    );
    // A late create response must never reach observeId after cancellation released the lock.
    const value = await awaitWithSignal(response, budget.signal, () => {
      observeUncertainPost?.();
      return budget.stopError('allocation');
    }).finally(() => clearTimeout(timer));
    if (value === RETRY_CREATION) observeUncertainPost?.();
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
function readRetryAfterSeconds(value: string | null): bigint | undefined {
  return value && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

function readRetryAfterMs(value: string | null): bigint {
  return (readRetryAfterSeconds(value) ?? 0n) * 1_000n;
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
  if (containsCloudCredential(id, sessionCredentials(access, body))) throw invalidSession();
}

function sessionCredentials(access: CloudAccess, body?: Record<string, unknown>) {
  return [
    access.accessToken,
    ...(access.credentials ?? []),
    readScopedToken(body?.attach, false),
    readScopedToken(body?.attach, true),
  ].filter((value): value is string => value !== undefined);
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
  observeRefusal: () => void,
): Promise<CreateAnswer> {
  try {
    const response = requireCloudApiAnswer(await fetch(url, init), url.origin);
    const { status } = response;
    if (status === 404 || status === 405 || isDefinitiveCreateStatus(status)) observeRefusal();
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
  if (status >= 500) return await readCreateServerFailure(response, url);
  if (status === 404 || status === 405) {
    // A plain create route has no typed meaning for these, so its explanation is shown as for any
    // other unclassified refusal.
    if (url.pathname === SESSIONS_PATH) {
      const body = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
      throw genericCreateRejection(status, undefined, body);
    }
    await response.body?.cancel().catch(() => undefined);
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
      // Any other 4xx, such as a 401 or 403 without a setup marker, keeps the server's explanation.
      classifyRejectedBody: (parsed) =>
        (status === 403 ? setupRequired(parsed, url.origin) : undefined) ??
        genericCreateRejection(status, undefined, asCloudRecord(parsed)),
    }),
  );
  if (!body || !isSessionId(body.id)) throw invalidSession();
  return { kind: 'created', id: body.id, body };
}

// Replay an ambiguous server failure. A named refusal ended this attempt without a booking.
async function readCreateServerFailure(response: Response, url: URL): Promise<CreateAnswer> {
  const { status } = response;
  const refusal =
    status === 503
      ? CLOUD_SESSION_API_REASONS.vendorUnavailable
      : status === 502 && url.pathname === PRELOADED_SESSIONS_PATH
        ? CLOUD_SESSION_API_REASONS.appPreloadFailed
        : undefined;
  if (!refusal) {
    await response.body?.cancel();
    return RETRY_CREATION;
  }
  const body = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
  if (body?.error !== refusal.reason) return RETRY_CREATION;
  const seconds = readRetryAfterSeconds(response.headers.get('retry-after'));
  const delay =
    seconds !== undefined && seconds <= MAX_RETRY_AFTER_SECONDS ? Number(seconds) : undefined;
  throw serverCreateRejection(status, refusal.reason, body.message ?? body.detail, delay);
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

function isDefinitiveCreateStatus(status: unknown): boolean {
  return status === 400 || status === 402 || status === 422 || status === 429;
}

export function isDefinitiveCloudCreateRejection(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const { status, reason } = error.details ?? {};
  return (
    isDefinitiveCreateStatus(status) ||
    reason === CLOUD_SETUP_REASONS.setupRequired.reason ||
    reason === CLOUD_SESSION_API_REASONS.budgetUnsupported.reason ||
    reason === CLOUD_SESSION_API_REASONS.appSourceUnsupported.reason ||
    reason === CLOUD_SESSION_API_REASONS.appPreloadFailed.reason ||
    reason === CLOUD_SESSION_API_REASONS.vendorUnavailable.reason ||
    (status === 409 && reason === 'session_not_running')
  );
}

export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

export type ReadinessReceiptOutcome = 'accepted' | 'rejected' | 'unconfirmed';

/**
 * One readiness observation, captured once at commit. `elapsedMs` identifies it: every attempt
 * sends the same device and stage timings, because the cloud session API keeps the first ones.
 */
export type CloudReadinessReceipt = {
  elapsedMs: number;
  device?: CloudReceiptDevice;
  /** The client stages that ran before the receipt was built. */
  timings?: ReceiptTiming[];
};

/**
 * Reports one readiness observation with the original create key. 204 accepts it, also on replay;
 * 404, 409 and 422 reject it for good. Any other answer leaves the receipt for a later attempt.
 */
export function postCloudReadinessReceipt(
  access: CloudAccess,
  id: string,
  key: string,
  { elapsedMs, device, timings }: CloudReadinessReceipt,
): Promise<ReadinessReceiptOutcome> {
  return postCloudReceipt(access, id, key, 'readiness', {
    elapsedMs,
    ...(device ? { device } : {}),
    ...(timings?.length ? { timings } : {}),
  });
}

export async function postCloudReceipt(
  access: CloudAccess,
  id: string,
  key: string,
  route: 'readiness' | 'build-receipts',
  receipt: CloudReadinessReceipt | import('./build-receipt.ts').CloudBuildReceipt,
): Promise<ReadinessReceiptOutcome> {
  const url = sessionUrl(access, id);
  url.pathname += `/${route}`;
  try {
    const response = await fetchCloudApi(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${access.accessToken}`,
        'content-type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(receipt),
      signal: route === 'readiness' ? AbortSignal.timeout(READINESS_RECEIPT_TIMEOUT_MS) : undefined,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 204 || response.status === 200) return 'accepted';
    if ([404, 409, 422].includes(response.status)) return 'rejected';
    return 'unconfirmed';
  } catch {
    return 'unconfirmed';
  }
}

async function deleteCloudSession(
  access: CloudAccess,
  id: string,
  wait: boolean,
): Promise<CloudSessionObservation> {
  const url = sessionUrl(access, id);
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
    if (response.ok) return await confirmCloudRelease(response, url, id, access);
    if (response.status === 409) {
      const observed = await observeConflict(access, id, wait);
      if (observed) return observed;
    }
    await readCloudJsonResponse(response, { origin: url.origin, rejectedMessage });
    throw unexpectedCloudApiAnswer(url.origin, response.status);
  } catch (error) {
    if (error instanceof AppError) {
      error.details = { status: response.status, ...error.details };
      throw error;
    }
    throw new AppError('COMMAND_FAILED', rejectedMessage, { status: response.status }, error);
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

/**
 * Stops a session that still runs and returns its confirmed end. With `wait`, a pending stop is
 * read again for up to two minutes. A stop still in progress throws CloudStopPending.
 */
export async function endCloudSession(
  access: CloudAccess,
  observed: CloudSessionObservation,
  wait = false,
): Promise<CloudSessionObservation> {
  const { id } = observed;
  const stopped =
    observed.phase === 'active' ? await deleteCloudSession(access, id, wait) : observed;
  const last = wait
    ? await settleCloudSession(stopped, () => readCloudSession(access, id), stopSettled)
    : stopped;
  if (last.phase === 'ended') return last;
  if (last.phase === 'ending') throw new CloudStopPending(id);
  throw new AppError(
    'COMMAND_FAILED',
    'Could not confirm that the hosted broker ended the session.',
  );
}

/** Reads an ended session again while its charge is pending. A failed read keeps `ended`. */
export async function settleCloudCharge(
  access: CloudAccess,
  ended: CloudSessionObservation,
): Promise<CloudSessionObservation> {
  const read = () => readCloudSession(access, ended.id);
  return await settleCloudSession(ended, read, chargeSettled).catch(() => ended);
}

/**
 * The session read after a DELETE conflict: a matching stop or end, or undefined to keep the 409.
 * A database timeout is read again only when the caller waits. A read that the broker refuses or
 * that names no session gives no answer; a stop refusal and a transport failure propagate.
 */
async function observeConflict(access: CloudAccess, id: string, wait: boolean) {
  const read = async (): Promise<CloudSessionObservation> =>
    await readCloudSession(access, id).catch((error: unknown) => {
      if (!(error instanceof AppError) || error.details?.status === undefined) throw error;
      return { id, phase: 'active' };
    });
  const first = await read();
  const last =
    wait && first.phase === 'busy'
      ? await settleCloudSession(first, read, ({ phase }) => phase !== 'busy')
      : first;
  return last.phase === 'ending' || last.phase === 'ended' ? last : undefined;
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

function sessionUrl(access: CloudAccess, id: string): URL {
  if (!isSessionId(id)) throw invalidSession();
  assertSafeAllocationId(id, access);
  return new URL(`${SESSIONS_PATH}/${id}`, access.cloudBaseUrl);
}

const SESSION_PHASES = new Map<string, CloudSessionObservation['phase']>([
  ['running', 'active'],
  ['allocating', 'active'],
  ['ending', 'ending'],
  ['failed', 'ended'],
  ['settled', 'ended'],
]);

/** A session body that names `id`, or undefined. A provider stop refusal throws its message. */
function observeSession(
  body: Record<string, unknown> | undefined,
  id: string,
  access: CloudAccess,
  retryAfter: string | null,
): CloudSessionObservation | undefined {
  const phase = typeof body?.state === 'string' ? SESSION_PHASES.get(body.state) : undefined;
  if (!body || body.id !== id || !phase) return undefined;
  const credentials = sessionCredentials(access, body);
  checkStopError(body, credentials);
  const charge = readCloudCharge(body.charge, credentials);
  return { id, phase, charge, retryAfterMs: retryAfterWithinBudget(retryAfter) };
}

function retryAfterWithinBudget(value: string | null): number {
  const ms = readRetryAfterMs(value);
  return Number(ms > 120_000n ? 120_000n : ms);
}

/** A 202 or 204 without a body confirms a release. Any other success must name the session. */
async function confirmCloudRelease(
  response: Response,
  url: URL,
  id: string,
  access: CloudAccess,
): Promise<CloudSessionObservation> {
  const { status } = response;
  const text = await readResponseText(
    response,
    MAX_SESSION_RESPONSE_BYTES,
    'Cloud session release response too large.',
  );
  if (!text && (status === 202 || status === 204)) return { id, phase: 'ended' };
  const body = asCloudRecord(parseJson(text));
  // An accepted stop may omit the id of the session that the URL names.
  const named = body?.state === 'ending' ? { id, ...body } : body;
  const observed = observeSession(named, id, access, response.headers.get('retry-after'));
  // Only an accepted stop (202) may still be ending.
  const accepted = observed?.phase === 'ended' || (observed?.phase === 'ending' && status === 202);
  if (!observed || !accepted) throw unexpectedCloudApiAnswer(url.origin, status);
  return observed;
}

/** The ordinary session read. A database timeout answers `busy` with the broker's delay. */
async function readCloudSession(access: CloudAccess, id: string): Promise<CloudSessionObservation> {
  const url = sessionUrl(access, id);
  const response = await fetchCloudRelease(url, access, 'GET');
  const retryAfter = response.headers.get('retry-after');
  if (response.status === 503) {
    const error = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
    if (error?.error === 'database_timeout')
      return { id, phase: 'busy', retryAfterMs: retryAfterWithinBudget(retryAfter) };
    throw new AppError('COMMAND_FAILED', 'Cloud session API is unavailable.', { status: 503 });
  }
  const body = await readCloudJsonResponse(response, {
    origin: url.origin,
    rejectedMessage: 'Cloud session API could not read the session.',
    maxBytes: MAX_SESSION_RESPONSE_BYTES,
  });
  const observed = observeSession(asCloudRecord(body), id, access, retryAfter);
  if (!observed) throw unexpectedCloudApiAnswer(url.origin, response.status);
  return observed;
}

/** The session's charge, read again while it is pending for up to two minutes. */
export async function lookupCloudCharge(access: CloudAccess, id: string) {
  const read = () => readCloudSession(access, id);
  const last = await settleCloudSession(await read(), read, chargeSettled);
  if (last.phase === 'busy')
    throw new AppError('COMMAND_FAILED', 'Could not read the cloud session cost in time.');
  return last.charge ?? pendingCharge;
}

/** The value of a JSON text, or `undefined` for a text that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
  const attachment = endAttachmentByDeadline(
    parseCloudAttachment(record.attach, transport),
    deadlineAt,
  );
  if (
    !attachment ||
    !isCloudPlatform(platform) ||
    platform !== request.platform ||
    !isPublicCatalogId(vendor) ||
    (request.vendor && vendor !== request.vendor) ||
    !deadlineAt ||
    (viewerUrl !== undefined && !isCredentialEndpoint(viewerUrl)) ||
    (attachment.kind === 'plugin' && !isUsablePluginAttachment(attachment, deadlineAt))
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
    ...readCloudGrant(record, request, sessionCredentials(access, record)),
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
