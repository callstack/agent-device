// The read-only readiness check `connect cloud` runs before a new booking. It names every account
// blocker at once, so a new account fixes them in one pass instead of one per run. A cloud without
// the check, or one that cannot answer the first one, leaves the decision to session create. The
// check sends the platform and the `accepts` list that create will send, so both agree.

import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { styleTerminalLine, supportsColor } from '@agent-device/command-output';
import { detectAuthMode } from '../auth-session.ts';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  containsCloudCredential,
  fetchCloudApi,
  readBoundedCloudJson,
} from '../cloud-response.ts';
import { writeStderr, writeStderrRaw } from '../process-exit.ts';
import {
  ACCOUNT_LIMIT_ACTION,
  CONCURRENCY_LIMIT_MESSAGE,
  LIMIT_REFUSAL_MESSAGES,
  accountNextStep,
  readBalanceRefusal,
  readMicroUsd,
  type AccountStep,
} from './cloud-account-blockers.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import { clientUpgradeRequired, isClientUpgradeRequired } from './cloud-client-upgrade.ts';
import { CLOUD_SETUP_REASONS, readSetupUrl } from './cloud-setup-required.ts';
import { HOSTED_READINESS_REASONS } from './hosted-readiness.ts';

const READINESS_PATH = '/v1/sessions/readiness';
const READINESS_REQUEST_TIMEOUT_MS = 10_000;
const MAX_READINESS_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const POLL_INTERVAL_MS = 5_000;
/** The longest a terminal waits for the account, across every check of one connect. */
export const READINESS_MAX_WAIT_MS = 30 * 60_000;
const REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const UNKNOWN_REASON = CLOUD_SESSION_API_REASONS.unknownBlocker.reason;
// The largest encoded `accepts` query parameter the readiness check takes.
const MAX_ACCEPTS_QUERY_BYTES = 8 * 1024;
const NO_VENDOR_MATCHES = 'no_vendor_matches';
const LIMIT_STEP: AccountStep = { action: ACCOUNT_LIMIT_ACTION, label: 'Limit' };

type ReadinessBlocker = {
  reason: string;
  /** False for a reason this client does not know, which it still reports. */
  known: boolean;
  /** A cap or budget that waiting does not lift: connect refuses at once with every blocker. */
  refuses?: boolean;
  sentence: string;
  step: AccountStep;
  details: Record<string, unknown>;
  retryAfterSeconds?: number;
};

type Readiness =
  | { kind: 'ready' }
  | { kind: 'blocked'; blockers: ReadinessBlocker[] }
  // No vendor matches the request, so create reports it with the requested capabilities.
  | { kind: 'no-match' }
  | { kind: 'unknown' };

type ReadinessAccess = {
  cloudBaseUrl: string;
  accessToken: string;
  credentials?: Iterable<string>;
};
type ReadinessQuery = {
  platform?: string;
  vendor?: string;
  accepts?: readonly unknown[];
};

const UNKNOWN: Readiness = { kind: 'unknown' };

/**
 * The account's readiness for the requested target. `unknown` covers a cloud without the check and
 * a reply that cannot be read. A target that create would refuse, such as an unknown vendor, is
 * answered with that same refusal, so it is `unknown` here and create explains it. An aborted
 * signal always throws: a cancelled check never reads as unknown.
 */
async function readCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  signal: AbortSignal,
  replaces = false,
): Promise<Readiness> {
  const url = readinessUrl(access.cloudBaseUrl, query);
  let response: Response;
  try {
    response = await fetchCloudApi(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${access.accessToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(READINESS_REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    signal.throwIfAborted();
    return UNKNOWN;
  }
  if (response.status === 422) {
    const refusal = asCloudRecord(
      await readBoundedCloudJson(response, MAX_READINESS_RESPONSE_BYTES),
    );
    signal.throwIfAborted();
    if (isClientUpgradeRequired(refusal))
      throw clientUpgradeRequired(response.status, refusal, readinessCredentials(access));
    return UNKNOWN;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    return UNKNOWN;
  }
  const body = asCloudRecord(await readBoundedCloudJson(response, MAX_READINESS_RESPONSE_BYTES));
  signal.throwIfAborted();
  if (body?.ready === true) return { kind: 'ready' };
  if (body?.ready !== false || !Array.isArray(body.blockers)) return UNKNOWN;
  const credentials = readinessCredentials(access);
  const reply = { noMatch: false, lifted: false };
  const blockers = body.blockers.flatMap((item) => {
    const fields = asCloudRecord(item);
    if (fields?.error === NO_VENDOR_MATCHES) {
      reply.noMatch = true;
      return [];
    }
    // Readiness counts the session a forced replacement ends, which the booking frees, so create
    // decides on the session limit once the old session is released.
    if (replaces && fields?.error === CLOUD_SESSION_API_REASONS.concurrencyLimit.reason) {
      reply.lifted = true;
      return [];
    }
    const blocker = readBlocker(fields, url.origin, credentials);
    return blocker ? [blocker] : [];
  });
  return classifyBlockers(blockers, reply);
}

function readinessCredentials(access: ReadinessAccess): string[] {
  return [access.accessToken, ...(access.credentials ?? [])];
}

/**
 * Account refusals come first. A vendor mismatch goes to create, which reports it with the requested
 * capabilities, only when no account blocker is known; a reply blocked only by what the booking
 * lifts counts as ready.
 */
function classifyBlockers(
  blockers: ReadinessBlocker[],
  reply: { noMatch: boolean; lifted: boolean },
): Readiness {
  if (blockers.some((blocker) => blocker.known)) return { kind: 'blocked', blockers };
  if (reply.noMatch) return { kind: 'no-match' };
  if (blockers.length > 0) return { kind: 'blocked', blockers };
  return reply.lifted ? { kind: 'ready' } : UNKNOWN;
}

/**
 * The check's URL. An `accepts` list too large for the query is left out: the check then answers for
 * any transport, and create still decides with the full list.
 */
function readinessUrl(cloudBaseUrl: string, query: ReadinessQuery): URL {
  const url = new URL(READINESS_PATH, cloudBaseUrl);
  if (query.platform) url.searchParams.set('platform', query.platform);
  if (query.vendor) url.searchParams.set('vendor', query.vendor);
  if (query.accepts) {
    const accepts = new URLSearchParams({ accepts: JSON.stringify(query.accepts) }).toString();
    if (accepts.length <= MAX_ACCEPTS_QUERY_BYTES) {
      url.search = url.search ? `${url.search}&${accepts}` : `?${accepts}`;
    }
  }
  return url;
}

/**
 * One blocker, with only the fields this client validated. A blocker whose fields reveal a cloud
 * credential keeps its reason and drops every amount and link.
 */
function readBlocker(
  item: Record<string, unknown> | undefined,
  origin: string,
  credentials: string[],
): ReadinessBlocker | undefined {
  if (!item) return undefined;
  const fields = containsCloudCredential(item, credentials) ? { error: item.error } : item;
  const blocker = knownBlocker(fields, origin, credentials);
  // A reason that is itself a credential keeps its behavior and is reported as unknown.
  if (blocker && containsCloudCredential(String(fields.error), credentials)) {
    return { ...blocker, reason: UNKNOWN_REASON };
  }
  return blocker ?? unknownBlocker(fields.error, credentials);
}

function knownBlocker(
  fields: Record<string, unknown>,
  origin: string,
  credentials: string[],
): ReadinessBlocker | undefined {
  switch (fields.error) {
    case CLOUD_SESSION_API_REASONS.accountThrottled.reason:
      return throttledBlocker(fields);
    case CLOUD_SETUP_REASONS.setupRequired.reason:
      return setupBlocker(fields, origin);
    case CLOUD_SESSION_API_REASONS.insufficientBalance.reason:
      return balanceBlocker(fields, origin);
    case CLOUD_SESSION_API_REASONS.concurrencyLimit.reason:
      return concurrencyBlocker();
    case CLOUD_SESSION_API_REASONS.accountCapExceeded.reason:
      return limitBlocker(CLOUD_SESSION_API_REASONS.accountCapExceeded.reason);
    case CLOUD_SESSION_API_REASONS.keyBudgetExceeded.reason:
      return limitBlocker(CLOUD_SESSION_API_REASONS.keyBudgetExceeded.reason);
    case CLOUD_SESSION_API_REASONS.sponsoredBudgetExceeded.reason:
      return sponsoredBudgetBlocker(fields, credentials);
    default:
      return undefined;
  }
}

function throttledBlocker(fields: Record<string, unknown>): ReadinessBlocker {
  const seconds = fields.retryAfterSeconds;
  const retryAfterSeconds =
    typeof seconds === 'number' &&
    Number.isSafeInteger(seconds) &&
    seconds > 0 &&
    seconds <= MAX_RETRY_AFTER_SECONDS
      ? seconds
      : undefined;
  return {
    reason: CLOUD_SESSION_API_REASONS.accountThrottled.reason,
    known: true,
    sentence: 'The account is limited for a while.',
    step: {
      action: retryAfterSeconds
        ? `wait ${retryAfterSeconds} seconds for the account limit to lift`
        : 'wait for the account limit to lift',
      label: 'Limit',
    },
    details: retryAfterSeconds ? { retryAfterSeconds } : {},
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  };
}

function setupBlocker(fields: Record<string, unknown>, origin: string): ReadinessBlocker {
  const reason = CLOUD_SETUP_REASONS.setupRequired.reason;
  if (fields.setupBy === 'team_owner') {
    return {
      reason,
      known: true,
      sentence: 'The team owner has not finished the account setup.',
      step: { action: 'ask the team owner to finish setup', label: 'Finish setup' },
      details: { setupBy: 'team_owner' },
    };
  }
  const setupUrl = readSetupUrl(fields.setupUrl, origin);
  return {
    reason,
    known: true,
    sentence: 'The account setup is not finished.',
    step: {
      action: 'finish setup',
      label: 'Finish setup',
      ...(setupUrl ? { url: setupUrl } : {}),
    },
    details: { setupBy: 'caller', ...(setupUrl ? { setupUrl } : {}) },
  };
}

function balanceBlocker(fields: Record<string, unknown>, origin: string): ReadinessBlocker {
  const balance = readBalanceRefusal(fields, origin);
  return {
    reason: CLOUD_SESSION_API_REASONS.insufficientBalance.reason,
    known: true,
    sentence: `The balance is too low.${balance.amounts}`,
    step: {
      action: 'top up the balance',
      label: 'Top up',
      ...(balance.details.topUpUrl ? { url: balance.details.topUpUrl } : {}),
    },
    details: balance.details,
  };
}

/** A full set of sessions lifts once one ends, so connect waits for it. */
function concurrencyBlocker(): ReadinessBlocker {
  return {
    reason: CLOUD_SESSION_API_REASONS.concurrencyLimit.reason,
    known: true,
    sentence: CONCURRENCY_LIMIT_MESSAGE,
    step: { action: 'disconnect a cloud session or wait for one to end', label: 'Sessions' },
    details: {},
  };
}

/** A spending cap or budget does not lift while connect waits, so connect refuses at once. */
function limitBlocker(reason: keyof typeof LIMIT_REFUSAL_MESSAGES): ReadinessBlocker {
  return {
    reason,
    known: true,
    refuses: true,
    sentence: LIMIT_REFUSAL_MESSAGES[reason],
    step: LIMIT_STEP,
    details: {},
  };
}

/**
 * A sponsored budget resets monthly at `resetsAt` and only support can raise it, so the step names
 * the team owner and the reset. With budget left and no reset date, a shorter session can fit.
 */
function sponsoredBudgetBlocker(
  fields: Record<string, unknown>,
  credentials: string[],
): ReadinessBlocker {
  const reason = CLOUD_SESSION_API_REASONS.sponsoredBudgetExceeded.reason;
  const canonical = canonicalCloudTimestamp(fields.resetsAt);
  const shown = canonical && `${canonical.slice(0, 10)} ${canonical.slice(11, 16)} UTC`;
  // A reset date whose normalized or shown form is a credential is withheld; the step stays.
  const resetsAt =
    canonical && !containsCloudCredential([canonical, shown], credentials) ? canonical : undefined;
  const remaining = readMicroUsd(fields.remainingUsdMicros);
  const alternative = resetsAt
    ? `, or wait until it resets on ${shown}`
    : remaining && BigInt(remaining) > 0n
      ? ', or request a shorter session'
      : '';
  return {
    reason,
    known: true,
    refuses: true,
    sentence: LIMIT_REFUSAL_MESSAGES[reason],
    step: {
      action: `ask your team owner to contact support to raise the sponsored budget${alternative}`,
      label: 'Budget',
    },
    details: resetsAt ? { resetsAt } : {},
  };
}

function unknownBlocker(error: unknown, credentials: string[]): ReadinessBlocker {
  const reason =
    typeof error === 'string' &&
    REASON_PATTERN.test(error) &&
    !containsCloudCredential(error, credentials)
      ? error
      : UNKNOWN_REASON;
  return {
    reason,
    known: false,
    sentence: `The cloud reports another blocker (${reason}).`,
    step: { action: 'resolve the other account issue in the cloud console', label: 'Account' },
    details: {},
  };
}

/** The details every blocker adds, in the cloud's order: reasons, links, amounts and waits. */
function blockerDetails(blockers: ReadinessBlocker[]): Record<string, unknown> {
  return Object.assign(
    { blockers: blockers.map((blocker) => blocker.reason) },
    ...blockers.map((blocker) => blocker.details),
  );
}

/** One failure that names every blocker, its link, and the amounts. */
function accountBlockersError(blockers: ReadinessBlocker[]): AppError {
  return new AppError(
    'ACCOUNT_ACTION_REQUIRED',
    `The cloud account cannot start a session yet. ${blockers.map((blocker) => blocker.sentence).join(' ')}`,
    {
      // The first reason this client declares; `details.blockers` lists the cloud's own names.
      reason: blockers.find((blocker) => blocker.known)?.reason ?? UNKNOWN_REASON,
      ...blockerDetails(blockers),
      hint: accountNextStep(blockers.map((blocker) => blocker.step)),
    },
  );
}

/** Ctrl-C during the wait: the typed connect cancellation (exit 130), with what is still missing. */
function cancelledWait(blockers: ReadinessBlocker[]): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Connect was interrupted while it waited for the account, so nothing was booked.',
    {
      reason: HOSTED_READINESS_REASONS.cancelled.reason,
      stage: 'readiness',
      ...blockerDetails(blockers),
      hint: 'Run connect again once the account is ready.',
    },
  );
}

export type ReadinessIo = {
  /** A person at a terminal can answer and wait. Otherwise a blocked account fails at once. */
  interactive: boolean;
  /** This machine can open a browser, so the links can be opened for the person. */
  canOpenBrowser: boolean;
  write(text: string): void;
  ask(question: string, signal: AbortSignal): Promise<string>;
  openBrowser(url: string, signal: AbortSignal): Promise<boolean>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
};

type WaitLimits = {
  intervalMs?: number;
  maxWaitMs?: number;
  /** The booking replaces a connection, whose session slot it frees (see `readCloudReadiness`). */
  replaces?: boolean;
  /** The `performance.now()` time the wait ends, shared by every recheck of one connect. */
  endsAt?: number;
};

/**
 * Returns once the account can start a session, or when the first check cannot tell, so create
 * decides. A blocked account fails at once with every blocker when nobody can act on it. In a
 * terminal, it lists the blockers with their links, offers to open them, and checks again until
 * the cloud answers ready. Ctrl-C (`cancel`) ends with the typed cancellation at any point.
 */
export async function awaitCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  io: ReadinessIo,
  cancel: AbortSignal,
  limits: WaitLimits = {},
): Promise<void> {
  const first = await readFirstCheck(access, query, cancel, limits);
  // A first reply with no blocker this client knows is left to create, which explains it.
  if (first.kind !== 'blocked' || !first.blockers.some((blocker) => blocker.known)) return;
  if (!io.interactive || refuses(first.blockers)) throw accountBlockersError(first.blockers);
  await waitUntilReady({ access, query, io, cancel, limits }, first.blockers);
}

/**
 * The first check of a wait. With a shared deadline, a check that starts or answers after it never
 * reaches create: it ends with the reply's blockers, or with a typed timeout when none are known.
 */
async function readFirstCheck(
  access: ReadinessAccess,
  query: ReadinessQuery,
  cancel: AbortSignal,
  limits: WaitLimits,
): Promise<Readiness> {
  const { endsAt } = limits;
  const expired = () => endsAt !== undefined && performance.now() >= endsAt;
  if (expired()) throw readinessTimeout();
  const deadline =
    endsAt === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(1, Math.ceil(endsAt - performance.now())));
  let first: Readiness;
  try {
    first = await readCloudReadiness(
      access,
      query,
      deadline ? AbortSignal.any([cancel, deadline]) : cancel,
      limits.replaces,
    );
  } catch (error) {
    if (cancel.aborted) throw cancelledWait([]);
    if (deadline?.aborted) throw readinessTimeout();
    throw error;
  }
  if (!expired()) return first;
  if (first.kind === 'blocked' && first.blockers.some((blocker) => blocker.known)) {
    throw accountBlockersError(first.blockers);
  }
  throw readinessTimeout();
}

/** The shared account wait ended before a check could answer for the account. */
function readinessTimeout(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The account was not ready before the wait ended, so nothing was booked.',
    {
      reason: HOSTED_READINESS_REASONS.timeout.reason,
      stage: 'readiness',
      hint: 'Run connect again once the account is ready.',
    },
  );
}

type Wait = {
  access: ReadinessAccess;
  query: ReadinessQuery;
  io: ReadinessIo;
  cancel: AbortSignal;
  limits: WaitLimits;
};

/**
 * One deadline bounds the prompt, every browser launch, sleep and check. Once a block is known,
 * only an explicit ready ends the wait: an unreadable reply keeps the last blockers.
 */
async function waitUntilReady(wait: Wait, firstBlockers: ReadinessBlocker[]): Promise<void> {
  const state = { blockers: firstBlockers };
  const deadline = new AbortController();
  // The absolute deadline decides; the timer only aborts a step that is still in flight. A recheck
  // gets only the time an earlier wait of the same connect left.
  const endsAt =
    wait.limits.endsAt ?? performance.now() + (wait.limits.maxWaitMs ?? READINESS_MAX_WAIT_MS);
  const maxWaitMs = Math.max(0, endsAt - performance.now());
  if (maxWaitMs === 0) throw accountBlockersError(state.blockers);
  const timer = setTimeout(() => deadline.abort(), maxWaitMs);
  timer.unref?.();
  const signal = AbortSignal.any([wait.cancel, deadline.signal]);
  const assertOpen = () => {
    if (performance.now() >= endsAt) deadline.abort();
    signal.throwIfAborted();
  };
  try {
    wait.io.write(
      describeBlockers('The cloud account cannot start a session yet:', state.blockers),
    );
    await offerToOpenLinks(state.blockers, wait.io, signal, assertOpen);
    wait.io.write(
      `Waiting for the account to be ready. Checking every ${Math.round((wait.limits.intervalMs ?? POLL_INTERVAL_MS) / 1000)} seconds for up to ${minutes(maxWaitMs)}. Press Ctrl-C to stop.\n`,
    );
    if ((await pollUntilReady(wait, state, signal, assertOpen)) === 'ready') {
      wait.io.write('The account is ready. Starting the session.\n');
    }
  } catch (error) {
    if (wait.cancel.aborted) throw cancelledWait(state.blockers);
    if (deadline.signal.aborted) throw accountBlockersError(state.blockers);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function pollUntilReady(
  wait: Wait,
  state: { blockers: ReadinessBlocker[] },
  signal: AbortSignal,
  assertOpen: () => void,
): Promise<'ready' | 'create'> {
  for (;;) {
    assertOpen();
    await wait.io.sleep(nextCheckInMs(state.blockers, wait.limits), signal);
    assertOpen();
    const next = await readCloudReadiness(wait.access, wait.query, signal, wait.limits.replaces);
    // A reply that finished after the deadline, even a ready one, does not count.
    assertOpen();
    if (next.kind === 'ready') return 'ready';
    if (next.kind === 'no-match') return 'create';
    if (next.kind !== 'blocked') continue;
    if (refuses(next.blockers)) throw accountBlockersError(next.blockers);
    if (blockerKey(next.blockers) !== blockerKey(state.blockers)) {
      wait.io.write(describeBlockers('Still needed:', next.blockers));
    }
    state.blockers = next.blockers;
  }
}

function refuses(blockers: ReadinessBlocker[]): boolean {
  return blockers.some((blocker) => blocker.refuses);
}

/** The account limit's own delay when it names one, otherwise the poll interval. */
function nextCheckInMs(blockers: ReadinessBlocker[], limits: WaitLimits): number {
  const retryAfterSeconds = blockers.find(
    (blocker) => blocker.retryAfterSeconds,
  )?.retryAfterSeconds;
  return retryAfterSeconds ? retryAfterSeconds * 1000 : (limits.intervalMs ?? POLL_INTERVAL_MS);
}

function describeBlockers(heading: string, blockers: ReadinessBlocker[]): string {
  // A linked step reads as its short label and link; any other as its action.
  const lines = blockers.map(({ step }) =>
    step.url
      ? `  ${step.label}: ${step.url}`
      : `  ${step.action.charAt(0).toUpperCase()}${step.action.slice(1)}`,
  );
  return `\n${heading}\n${lines.join('\n')}\n`;
}

async function offerToOpenLinks(
  blockers: ReadinessBlocker[],
  io: ReadinessIo,
  signal: AbortSignal,
  assertOpen: () => void,
): Promise<void> {
  const urls = blockers.flatMap(({ step }) => (step.url ? [step.url] : []));
  if (urls.length === 0 || !io.canOpenBrowser) return;
  const question = `Open the ${urls.length === 1 ? 'link' : 'links'} in your browser? [Y/n] `;
  assertOpen();
  const answer = await io.ask(question, signal);
  if (!/^(?:y|yes)?$/i.test(answer.trim())) return;
  for (const url of urls) {
    assertOpen();
    if (!(await io.openBrowser(url, signal))) io.write(`Could not open the browser. Open ${url}\n`);
  }
}

function minutes(ms: number): string {
  const count = Math.max(1, Math.round(ms / 60_000));
  return `${count} ${count === 1 ? 'minute' : 'minutes'}`;
}

function blockerKey(blockers: ReadinessBlocker[]): string {
  return JSON.stringify(blockers.map(({ reason, step }) => [reason, step.action, step.url]));
}

/**
 * `awaitCloudReadiness` on this process: interactive only for a person at a terminal without
 * --json or CI. `cancel` is the connect's own Ctrl-C signal.
 */
export async function waitForCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  options: { env: EnvMap; json: boolean; cancel: AbortSignal; replaces: boolean; endsAt: number },
): Promise<void> {
  const mode = detectAuthMode(options.env);
  // NO_COLOR keeps links and styling off even when FORCE_COLOR is set.
  const styled =
    typeof options.env.NO_COLOR !== 'string' && supportsColor(options.env, process.stderr);
  await awaitCloudReadiness(
    access,
    query,
    {
      interactive: !options.json && mode !== 'non-interactive' && Boolean(process.stderr.isTTY),
      canOpenBrowser: mode === 'local-browser',
      write: (text) =>
        styled
          ? writeStderrRaw(text.split('\n').map(styleTerminalLine).join('\n'))
          : writeStderr(text),
      ask: askOnTerminal,
      openBrowser: async (url, signal) =>
        (await import('../browser-launch.ts')).openUrlInBrowser(url, { signal }),
      sleep: (ms, signal) => delay(ms, undefined, { signal }),
    },
    options.cancel,
    { replaces: options.replaces, endsAt: options.endsAt },
  );
}

async function askOnTerminal(question: string, signal: AbortSignal): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  // The prompt owns Ctrl-C while it reads, so it hands the key back to the connect's handler.
  terminal.on('SIGINT', () => process.emit('SIGINT'));
  try {
    return await terminal.question(question, { signal });
  } finally {
    terminal.close();
  }
}
