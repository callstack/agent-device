import { randomUUID } from 'node:crypto';
import { sleep } from '@agent-device/host-kit/retry';
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import type { BuildContext, BuildMachine } from '@agent-device/plugins/contract';
import {
  asCloudRecord,
  cloudRejectionCode,
  fetchCloudApi,
  readBoundedCloudJson,
  unexpectedCloudApiAnswer,
  withholdRevealingProse,
} from '../cloud-response.ts';
import type { HostedCloudAccess } from './cloud-access.ts';
import {
  ACCOUNT_LIMIT_HINT,
  formatUsdMicros,
  readBalanceRefusal,
  readMicroUsd,
} from './cloud-account-blockers.ts';
import { isCredentialEndpoint } from './cloud-attachment-schema.ts';
import { MAX_SESSION_RESPONSE_BYTES } from './cloud-session-api.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import { setupRequired } from './cloud-setup-required.ts';

const BUILD_SERVICE = {
  // DeviceRouter builds are not enabled for this account. Use your own build account instead.
  disabled: { reason: 'build_not_enabled' },
  // No builder can take the build now. Try again in a few minutes.
  unavailable: { reason: 'build_service_unavailable' },
  // The account already runs its maximum number of builds. Wait for one to finish.
  busy: { reason: 'build_limit' },
  // The team member reached their spending limit.
  member: { reason: 'member_budget_exceeded' },
  // The quote expired and the new one is higher or has another payer. Nothing was started.
  quote: { reason: 'build_quote_changed' },
  // The build machine stopped before the app was ready. The CLI does not start another one.
  lost: { reason: 'build_machine_lost' },
} as const satisfies ReasonTable<'build'>;

const LATER = 'Try again in a few minutes.';
const { disabled, unavailable } = BUILD_SERVICE;
/** Message, hint and, where it differs from the service's own code, the published reason. */
const REFUSALS: Record<string, readonly [string, string, string?]> = {
  not_found: [
    'DeviceRouter builds are not enabled for this account.',
    'You can build with your own provider account: add --builder, --build-key-env and --max-build-minutes.',
    disabled.reason,
  ],
  key_budget_exceeded: ['This API key reached its spending limit.', ACCOUNT_LIMIT_HINT],
  account_cap_exceeded: ['The account reached its spending cap.', ACCOUNT_LIMIT_HINT],
  member_budget_exceeded: ['You reached your spending limit in this team.', ACCOUNT_LIMIT_HINT],
  sponsored_budget_exceeded: ['The sponsored budget is used up.', ACCOUNT_LIMIT_HINT],
  build_limit: ['The account already runs its maximum number of builds.', LATER],
  concurrency_limit: ['The account already runs its maximum number of cloud sessions.', LATER],
  account_throttled: ['DeviceRouter limits this account for a while.', LATER],
  vendor_full: ['All builders are busy.', LATER, unavailable.reason],
  vendor_refused: ['The builder refused to start.', LATER, unavailable.reason],
};

type Answer = {
  status: number;
  body?: Record<string, unknown>;
  origin: string;
  /** What the request sent, so that no server text can repeat it. */
  credentials: string[];
};

/** The ID becomes a URL path segment, so it holds nothing that could change the route. */
function isBuildId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
}

function refusal({ status, body, origin, credentials }: Answer, quote?: BuildQuote): AppError {
  const code = status === 404 ? 'not_found' : String(body?.error);
  const known = Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : undefined;
  if (known) {
    const [message, hint, reason = code] = known;
    const owner = hint === ACCOUNT_LIMIT_HINT ? 'ACCOUNT_ACTION_REQUIRED' : 'COMMAND_FAILED';
    return new AppError(owner, message, { status, reason, hint });
  }
  if (status === 402) {
    const { amounts, hint, details } = readBalanceRefusal(body, origin);
    const { reason } = CLOUD_SESSION_API_REASONS.insufficientBalance;
    const message = `The DeviceRouter balance is too low for this build.${amounts}`;
    return new AppError('ACCOUNT_ACTION_REQUIRED', message, { status, reason, hint, ...details });
  }
  const { reason } = CLOUD_SESSION_API_REASONS.budgetExceeded;
  if (code === reason) {
    const most = quote ? ` It can cost up to ${dollars(quote.maxUsdMicros)}.` : '';
    const message = `This build does not fit in --max-usd.${most}`;
    return new AppError('INVALID_ARGS', message, { status, reason, hint: 'Raise --max-usd.' });
  }
  if (status < 400 && !body?.error) return unexpectedCloudApiAnswer(origin, status);
  const message = `DeviceRouter refused the build (HTTP ${status}).`;
  const setup = setupRequired(body, origin);
  if (setup) return withholdRevealingProse(setup, credentials);
  return new AppError(cloudRejectionCode(status), message, { status });
}

function noBuilder(dispatched: 'no' | 'unknown') {
  const { reason } = BUILD_SERVICE.unavailable;
  return new AppError('COMMAND_FAILED', 'No builder is available.', {
    reason,
    hint: LATER,
    dispatched,
  });
}

type Request = { body?: Record<string, unknown>; key?: string; timeoutMs?: number };
type BuildApi = (method: string, path: string, request?: Request) => Promise<Answer>;

/** `secret` receives every credential before a caller can print an answer. */
export function buildApi(
  signIn: () => Promise<HostedCloudAccess>,
  secret: (value: string) => void,
): BuildApi {
  let access: HostedCloudAccess | undefined;
  return async (method, path, { body, key, timeoutMs = 10_000 } = {}) => {
    // A login token can expire before a long build ends.
    if (!access || (access.expiresAt && Date.parse(access.expiresAt) < Date.now() + 60_000)) {
      access = await signIn();
    }
    const credentials = [access.accessToken, ...(access.credentials ?? [])];
    credentials.forEach(secret);
    const url = new URL(`/v1/builds${path}`, access.cloudBaseUrl);
    const headers = {
      authorization: `Bearer ${access.accessToken}`,
      'content-type': 'application/json',
      ...(key && { 'Idempotency-Key': key }),
    };
    const signal = AbortSignal.timeout(timeoutMs);
    const init = { method, headers, body: body && JSON.stringify(body), signal };
    const response = await fetchCloudApi(url, init);
    const value = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
    const token = asCloudRecord(value?.access)?.token;
    if (typeof token === 'string') secret(token);
    return { status: response.status, body: value, origin: url.origin, credentials };
  };
}

type BuildQuote = {
  quoteId: string;
  builder: string;
  funding: string;
  maxUsdMicros: number;
  maxMinutes: number;
};

/** Asks who pays and the most the build can cost. It names the platform, never the source. */
export async function quoteBuild(api: BuildApi): Promise<BuildQuote> {
  const answer = await api('POST', '/quote', { body: { platform: 'ios' } });
  const { status, body, origin } = answer;
  if (status !== 200 || !Array.isArray(body?.builders)) throw refusal(answer);
  if (body.builders.length === 0) throw noBuilder('no');
  const offer = asCloudRecord(body.builders[0]) ?? {};
  const { quoteId, builder, funding, routerUsdMicros: maxUsdMicros, maxMinutes } = offer;
  if (
    typeof quoteId !== 'string' ||
    typeof builder !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(builder) ||
    typeof funding !== 'string' ||
    !Object.hasOwn(PAYERS, funding) ||
    !isCount(maxUsdMicros) ||
    !isCount(maxMinutes)
  )
    throw unexpectedCloudApiAnswer(origin, status);
  return { quoteId, builder, funding, maxUsdMicros, maxMinutes };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function dollars(micros: number) {
  return formatUsdMicros(String(micros));
}

const PAYERS: Record<string, string> = {
  credit: 'Paid from your DeviceRouter balance',
  sponsored: 'Paid by a sponsored budget',
  provider_key: 'Paid by your own build account, which bills you separately',
};

export function renderQuote(quote: BuildQuote, maxUsdMicros = String(quote.maxUsdMicros)) {
  const most = Math.min(quote.maxUsdMicros, Number(maxUsdMicros));
  return `${PAYERS[quote.funding]}. DeviceRouter charges you at most ${dollars(most)}.`;
}

type MachineState =
  | { kind: 'quoted' }
  /** The create was sent. `id` is known once DeviceRouter accepts it. */
  | { kind: 'creating'; id?: string }
  | { kind: 'ready'; id: string; machine: BuildMachine }
  | { kind: 'stopping'; id: string }
  /** DeviceRouter accepted the stop. */
  | { kind: 'stopped'; id: string }
  | { kind: 'lost'; id: string; failure: AppError };

const HEARTBEAT_MS = 40_000;
const READY_MS = 300_000;
const CREATE_ATTEMPTS = 5;

type MachineOptions = {
  api: BuildApi;
  quote: BuildQuote;
  maxUsdMicros?: string;
  context: Pick<BuildContext, 'signal' | 'started' | 'ended'>;
};

/** Owns one build machine from the approved quote until DeviceRouter accepts its stop. */
export function buildMachine({ api, quote, maxUsdMicros, context }: MachineOptions) {
  const { signal } = context;
  const lost = new AbortController();
  const closed = new AbortController();
  const live = AbortSignal.any([signal, lost.signal]);
  let state: MachineState = { kind: 'quoted' };
  let stopping: Promise<void> | undefined;

  function lose(id: string, failure: AppError) {
    state = { kind: 'lost', id, failure };
    lost.abort(failure);
  }

  function observe(id: string, answer: Answer) {
    if (state.kind !== 'creating' && state.kind !== 'ready') return;
    const { status, body, origin } = answer;
    // A refused start can answer 200, so the error comes before the HTTP status.
    const refused = body?.id === id && body.error && body.error !== 'builder_unavailable';
    if (refused) return lose(id, refusal(answer, quote));
    if (status === 404 || body?.status === 'stopping' || body?.status === 'stopped')
      return lose(
        id,
        new AppError('COMMAND_FAILED', 'The build machine stopped before the app was ready.', {
          reason: BUILD_SERVICE.lost.reason,
          hint: 'Run the command again to start a new build.',
        }),
      );
    const access = asCloudRecord(body?.access);
    if (state.kind === 'ready' || body?.status !== 'ready' || !access) return;
    const { apiUrl, token } = access;
    if (!isCredentialEndpoint(apiUrl) || typeof token !== 'string' || !token.trim())
      return lose(id, unexpectedCloudApiAnswer(origin, status));
    state = { kind: 'ready', id, machine: { apiUrl, token } };
  }

  // A failed read says nothing about the machine, so a later read answers.
  async function read(id: string) {
    const answer = await api('GET', `/${id}`).catch(() => undefined);
    if (answer) observe(id, answer);
  }

  async function keepAlive(id: string) {
    while (!closed.signal.aborted) {
      await api('POST', `/${id}/heartbeat`).catch(() => undefined);
      await read(id);
      await sleep(HEARTBEAT_MS, closed.signal);
    }
  }

  /** Repeats a lost create with the same key, so DeviceRouter starts one machine at most. */
  async function create(quoteId: string): Promise<Answer> {
    const body = { quoteId, ...(maxUsdMicros && { maxUsdMicros }) };
    const request = { body, key: randomUUID(), timeoutMs: 30_000 };
    let unconfirmed = false;
    for (let attempt = 1; ; attempt++) {
      const answer = await api('POST', '', request).catch(() => undefined);
      const refused = answer && answer.status >= 400 && answer.status < 500;
      if (answer && (refused || isBuildId(answer.body?.id))) return answer;
      if (answer?.body?.error !== 'builder_unavailable') unconfirmed = true;
      if (attempt === CREATE_ATTEMPTS || (signal.aborted && !unconfirmed))
        throw unconfirmed
          ? new AppError('COMMAND_FAILED', 'DeviceRouter did not confirm the build machine.')
          : noBuilder('no');
      await sleep(2_000);
    }
  }

  async function requote() {
    const next = await quoteBuild(api);
    const { builder, funding } = quote;
    if (
      next.builder === builder &&
      next.funding === funding &&
      next.maxUsdMicros <= quote.maxUsdMicros
    )
      return next.quoteId;
    const message = `The quote expired and changed from ${dollars(quote.maxUsdMicros)} to ${dollars(next.maxUsdMicros)} at most. Nothing was started.`;
    const { reason } = BUILD_SERVICE.quote;
    const hint = 'Run the command again to accept the new quote.';
    throw new AppError('COMMAND_FAILED', message, { reason, hint, dispatched: 'no' });
  }

  async function start(): Promise<string> {
    state = { kind: 'creating' };
    let answer = await create(quote.quoteId);
    if (answer.body?.error === 'quote_unavailable' && !signal.aborted)
      answer = await create(await requote());
    const id = answer.body?.id;
    if (!isBuildId(id)) throw discloseDispatch(refusal(answer, quote), 'no');
    state = { kind: 'creating', id };
    context.started({ id });
    observe(id, answer);
    void keepAlive(id);
    return id;
  }

  async function ready(id: string): Promise<BuildMachine> {
    const deadline = performance.now() + READY_MS;
    while (performance.now() < deadline) {
      live.throwIfAborted();
      if (state.kind === 'ready') return state.machine;
      await sleep(1_000, live);
      await read(id);
    }
    throw noBuilder('unknown');
  }

  async function end(id: string) {
    closed.abort();
    if (state.kind !== 'lost') state = { kind: 'stopping', id };
    const answer = await api('DELETE', `/${id}`).catch(() => undefined);
    // Without a heartbeat, DeviceRouter stops the machine by itself.
    if (!answer || (answer.status >= 300 && answer.status !== 404)) return;
    if (state.kind !== 'lost') state = { kind: 'stopped', id };
    context.ended();
  }

  async function use<T>(work: (machine: BuildMachine, signal: AbortSignal) => Promise<T>) {
    const id = await start();
    const stop = () => void (stopping ??= end(id));
    signal.addEventListener('abort', stop, { once: true });
    try {
      const machine = await ready(id);
      return await work(machine, live).catch(async (error: unknown) => {
        if (!live.aborted) await read(id);
        throw error;
      });
    } catch (error) {
      throw state.kind === 'lost' && !signal.aborted ? state.failure : error;
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
      await stopping;
    }
  }

  /** The final cost if DeviceRouter already has it. It never waits for one. */
  async function cost(): Promise<string | undefined> {
    if (state.kind !== 'stopped') return;
    const answer = await api('GET', `/${state.id}`, { timeoutMs: 2_000 }).catch(() => undefined);
    const charge = asCloudRecord(answer?.body?.charge);
    const paid = readMicroUsd(charge?.usdMicros);
    const waived = readMicroUsd(charge?.waivedUsdMicros);
    if (charge?.status !== 'final' || !paid) return;
    return `Cost: ${formatUsdMicros(paid)}${waived ? ` (${formatUsdMicros(waived)} waived)` : ''}`;
  }

  return { use, cost };
}
