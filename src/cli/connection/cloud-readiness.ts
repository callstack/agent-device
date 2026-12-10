// The read-only readiness check `connect cloud` runs after sign-in and before it books. It names
// every account blocker at once, so a new account fixes them in one pass instead of one per run.
// A cloud without the check, or one that cannot answer it, leaves the decision to session create.

import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { styleTerminalLine, supportsColor } from '@agent-device/command-output';
import { detectAuthMode } from '../auth-session.ts';
import { asCloudRecord, fetchCloudApi, readBoundedCloudJson } from '../cloud-response.ts';
import { writeStderr, writeStderrRaw } from '../process-exit.ts';
import {
  accountNextStep,
  readBalanceShortfall,
  type AccountStep,
  type BalanceShortfall,
} from './cloud-account-blockers.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import {
  CLOUD_SETUP_REASONS,
  readSetupBlocker,
  type SetupBlocker,
} from './cloud-setup-required.ts';

const READINESS_PATH = '/v1/sessions/readiness';
const READINESS_REQUEST_TIMEOUT_MS = 10_000;
const MAX_READINESS_RESPONSE_BYTES = 64 * 1024;
const MAX_RETRY_AFTER_SECONDS = 86_400;
export const READINESS_POLL_INTERVAL_MS = 5_000;
export const READINESS_MAX_WAIT_MS = 30 * 60_000;

type ReadinessBlocker =
  | { reason: 'account_throttled'; retryAfterSeconds?: number; step: AccountStep }
  | { reason: 'setup_required'; setup: SetupBlocker; step: AccountStep }
  | { reason: 'insufficient_balance'; balance: BalanceShortfall; step: AccountStep };

type CloudReadiness = { ready: true } | { ready: false; blockers: ReadinessBlocker[] };

type ReadinessAccess = { cloudBaseUrl: string; accessToken: string };
export type ReadinessQuery = { platform?: string; vendor?: string };

/**
 * The account's readiness for the requested target, or undefined when the cloud has no readiness
 * check or cannot answer it: then session create decides, with its own refusals. A target that
 * create would refuse, such as an unknown vendor, is answered with that same refusal, so it is
 * left to create too.
 */
export async function readCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  signal: AbortSignal,
): Promise<CloudReadiness | undefined> {
  const url = new URL(READINESS_PATH, access.cloudBaseUrl);
  if (query.platform) url.searchParams.set('platform', query.platform);
  if (query.vendor) url.searchParams.set('vendor', query.vendor);
  let response: Response;
  try {
    response = await fetchCloudApi(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${access.accessToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(READINESS_REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const body = asCloudRecord(await readBoundedCloudJson(response, MAX_READINESS_RESPONSE_BYTES));
  if (body?.ready === true) return { ready: true };
  if (body?.ready !== false || !Array.isArray(body.blockers)) return undefined;
  const blockers = body.blockers.flatMap((item) => {
    const blocker = readBlocker(asCloudRecord(item), url.origin);
    return blocker ? [blocker] : [];
  });
  // A refusal with no blocker this client knows is left to create, which explains it.
  return blockers.length > 0 ? { ready: false, blockers } : undefined;
}

function readBlocker(
  item: Record<string, unknown> | undefined,
  origin: string,
): ReadinessBlocker | undefined {
  switch (item?.error) {
    case CLOUD_SESSION_API_REASONS.accountThrottled.reason: {
      const seconds = item.retryAfterSeconds;
      const retryAfterSeconds =
        Number.isSafeInteger(seconds) &&
        (seconds as number) > 0 &&
        (seconds as number) <= MAX_RETRY_AFTER_SECONDS
          ? (seconds as number)
          : undefined;
      return {
        reason: 'account_throttled',
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
        step: {
          action: retryAfterSeconds
            ? `wait ${retryAfterSeconds} seconds for the account limit to lift`
            : 'wait for the account limit to lift',
          label: 'Limit',
        },
      };
    }
    case CLOUD_SETUP_REASONS.setupRequired.reason: {
      const setup = readSetupBlocker(item, origin);
      return { reason: 'setup_required', setup, step: setup.step };
    }
    case CLOUD_SESSION_API_REASONS.insufficientBalance.reason: {
      const balance = readBalanceShortfall(item, origin);
      return { reason: 'insufficient_balance', balance, step: balance.step };
    }
    default:
      return undefined;
  }
}

function blockerSentence(blocker: ReadinessBlocker): string {
  switch (blocker.reason) {
    case 'account_throttled':
      return 'The account is limited for a while.';
    case 'setup_required':
      return blocker.setup.setupBy === 'team_owner'
        ? 'The team owner has not finished the account setup.'
        : 'The account setup is not finished.';
    case 'insufficient_balance':
      return `The balance is too low.${blocker.balance.amounts}`;
  }
}

/** One failure that names every blocker, its link, and the amounts, in the cloud's order. */
export function accountBlockersError(blockers: ReadinessBlocker[]): AppError {
  const setup = blockers.find((blocker) => blocker.reason === 'setup_required');
  const balance = blockers.find((blocker) => blocker.reason === 'insufficient_balance');
  const throttle = blockers.find((blocker) => blocker.reason === 'account_throttled');
  return new AppError(
    'ACCOUNT_ACTION_REQUIRED',
    `The cloud account cannot start a session yet. ${blockers.map(blockerSentence).join(' ')}`,
    {
      reason: blockers[0]!.reason,
      blockers: blockers.map((blocker) => blocker.reason),
      hint: accountNextStep(blockers.map((blocker) => blocker.step)),
      ...(setup ? { setupBy: setup.setup.setupBy } : {}),
      ...(setup?.setup.setupUrl ? { setupUrl: setup.setup.setupUrl } : {}),
      ...(balance?.balance.details ?? {}),
      ...(throttle?.retryAfterSeconds ? { retryAfterSeconds: throttle.retryAfterSeconds } : {}),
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
  openBrowser(url: string): Promise<boolean>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
};

/**
 * Returns once the account can start a session, or once readiness cannot be read, so create
 * decides. A blocked account fails at once with every blocker when nobody can act on it. In a
 * terminal, it lists the blockers with their links, offers to open them, and checks again until
 * the account is ready, the wait ends, or the person presses Ctrl-C.
 */
export async function awaitCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  io: ReadinessIo,
  signal: AbortSignal,
  limits: { intervalMs?: number; maxWaitMs?: number } = {},
): Promise<void> {
  const intervalMs = limits.intervalMs ?? READINESS_POLL_INTERVAL_MS;
  const maxWaitMs = limits.maxWaitMs ?? READINESS_MAX_WAIT_MS;
  const first = await readCloudReadiness(access, query, signal);
  if (!first || first.ready) return;
  let blockers = first.blockers;
  if (!io.interactive) throw accountBlockersError(blockers);
  try {
    io.write(describeBlockers('The cloud account cannot start a session yet:', blockers));
    await offerToOpenLinks(blockers, io, signal);
    io.write(
      `Waiting for the account to be ready. Checking every ${Math.round(intervalMs / 1000)} seconds for up to ${Math.round(maxWaitMs / 60_000)} minutes. Press Ctrl-C to stop.\n`,
    );
    let waitedMs = 0;
    for (;;) {
      const wait = Math.max(intervalMs, throttleWaitMs(blockers));
      if (waitedMs + wait > maxWaitMs) throw accountBlockersError(blockers);
      await io.sleep(wait, signal);
      waitedMs += wait;
      const next = await readCloudReadiness(access, query, signal);
      signal.throwIfAborted();
      if (!next || next.ready) {
        io.write('The account is ready. Starting the session.\n');
        return;
      }
      if (blockerKey(next.blockers) !== blockerKey(blockers)) {
        io.write(describeBlockers('Still needed:', next.blockers));
      }
      blockers = next.blockers;
    }
  } catch (error) {
    // Ctrl-C ends the wait with what is still missing, which is the reason nothing was booked.
    if (signal.aborted) throw accountBlockersError(blockers);
    throw error;
  }
}

function describeBlockers(heading: string, blockers: ReadinessBlocker[]): string {
  const lines = blockers.map(({ step }) => {
    const action = `${step.action.charAt(0).toUpperCase()}${step.action.slice(1)}`;
    return `  ${action}${step.url ? `: ${step.url}` : ''}`;
  });
  return `\n${heading}\n${lines.join('\n')}\n`;
}

async function offerToOpenLinks(
  blockers: ReadinessBlocker[],
  io: ReadinessIo,
  signal: AbortSignal,
): Promise<void> {
  const urls = blockers.flatMap(({ step }) => (step.url ? [step.url] : []));
  if (urls.length === 0 || !io.canOpenBrowser) return;
  const answer = await io.ask(
    urls.length === 1
      ? 'Open the link in your browser? [Y/n] '
      : 'Open the links in your browser? [Y/n] ',
    signal,
  );
  if (!/^(?:y|yes)?$/i.test(answer.trim())) return;
  for (const url of urls) {
    if (!(await io.openBrowser(url))) io.write(`Could not open the browser. Open ${url}\n`);
  }
}

function throttleWaitMs(blockers: ReadinessBlocker[]): number {
  const throttle = blockers.find((blocker) => blocker.reason === 'account_throttled');
  return (throttle?.retryAfterSeconds ?? 0) * 1000;
}

function blockerKey(blockers: ReadinessBlocker[]): string {
  return JSON.stringify(blockers.map(({ reason, step }) => [reason, step.action, step.url]));
}

/**
 * `awaitCloudReadiness` on this process: interactive only for a person at a terminal without
 * --json or CI, with Ctrl-C ending the wait.
 */
export async function waitForCloudReadiness(
  access: ReadinessAccess,
  query: ReadinessQuery,
  options: { env: EnvMap; json: boolean },
): Promise<void> {
  const mode = detectAuthMode(options.env);
  const styled = supportsColor(options.env, process.stderr);
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.once('SIGINT', onInterrupt);
  try {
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
        openBrowser: async (url) => (await import('../browser-launch.ts')).openUrlInBrowser(url),
        sleep: (ms, signal) => delay(ms, undefined, { signal }),
      },
      interrupt.signal,
    );
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }
}

async function askOnTerminal(question: string, signal: AbortSignal): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  // The prompt owns Ctrl-C while it reads, so it hands the key back to the wait's handler.
  terminal.on('SIGINT', () => process.emit('SIGINT'));
  try {
    return await terminal.question(question, { signal });
  } finally {
    terminal.close();
  }
}
