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
} from '../cloud-response.ts';
import type { HostedCloudAccess } from './cloud-access.ts';
import { formatUsdMicros } from './cloud-account-blockers.ts';
import { isCredentialEndpoint } from './cloud-attachment-schema.ts';
import { accountRefusal } from './cloud-create-rejection.ts';
import { MAX_SESSION_RESPONSE_BYTES } from './cloud-session-api.ts';
import { CLOUD_SESSION_API_REASONS } from './cloud-session-api-reasons.ts';
import { readCloudCharge } from './cloud-session-charge.ts';
import { setupRequired } from './cloud-setup-required.ts';

const BUILD_SERVICE = {
  // DeviceRouter builds are not enabled for this account. Use your own build account instead.
  disabled: { reason: 'build_not_enabled' },
  // No builder can take the build now. Try again in a few minutes.
  unavailable: { reason: 'build_service_unavailable' },
  // The account already runs its maximum number of builds. Wait for one to finish.
  busy: { reason: 'build_limit' },
  // The price quote expired or its payer changed, so nothing was started. Run the command again.
  quote: { reason: 'build_quote_changed' },
  // The build machine stopped before the app was ready. The CLI does not start another one.
  lost: { reason: 'build_machine_lost' },
} as const satisfies ReasonTable<'build'>;

/** DeviceRouter's own answer about a machine. It already carries its message, reason and hint. */
export class BuildMachineError extends AppError {}

const AGAIN = 'Run the command again.';
const LATER = 'Try again in a few minutes.';
const { lost, quote: oldQuote, busy, disabled, unavailable } = BUILD_SERVICE;
const { accountThrottled, sponsoredBudgetExceeded, budgetExceeded } = CLOUD_SESSION_API_REASONS;
/** The reason, message and next step for each code that only a build answers with. */
const REFUSALS = new Map<unknown, [{ reason: string }, string, string]>([
  ['build_limit', [busy, 'The account already runs its maximum number of builds.', LATER]],
  ['account_throttled', [accountThrottled, 'DeviceRouter limits this account for now.', LATER]],
  [
    'sponsored_budget_exceeded',
    [sponsoredBudgetExceeded, 'The sponsored budget is used up.', LATER],
  ],
  ['quote_unavailable', [oldQuote, 'The price quote is no longer valid.', AGAIN]],
  ['vendor_full', [unavailable, 'All builders are busy.', LATER]],
  ['vendor_refused', [unavailable, 'The builder refused to start.', LATER]],
  ['builder_unavailable', [unavailable, 'No builder is available.', LATER]],
  ['machine_lost', [lost, 'The build machine stopped before the app was ready.', AGAIN]],
  [
    'not_found',
    [
      disabled,
      'DeviceRouter builds are not enabled for this account.',
      'You can build with your own provider account: add --builder, --scheme, --build-key-env and --max-build-minutes.',
    ],
  ],
]);

function known(code: unknown) {
  const row = REFUSALS.get(code);
  if (!row) return;
  const [{ reason }, message, hint] = row;
  return new BuildMachineError('COMMAND_FAILED', message, { reason, hint });
}

type Answer = { status: number; body?: Record<string, unknown>; origin: string };

/** The refusal in local words, so no server text can repeat a credential. */
function refusal({ status, body, origin }: Answer): AppError {
  const refused =
    accountRefusal(status, body, origin, 'build') ??
    known(status === 404 ? 'not_found' : body?.error) ??
    setupRequired({ ...body, message: undefined }, origin);
  if (refused) return refused;
  if (status < 400 && !body?.error) return unexpectedCloudApiAnswer(origin, status);
  const message = `DeviceRouter refused the build (HTTP ${status}).`;
  return new AppError(cloudRejectionCode(status), message, { status });
}

type Request = {
  body?: Record<string, unknown>;
  key?: string;
  signal?: AbortSignal;
  /** Runs after the sign-in, directly before the request leaves. It throws to keep it back. */
  onSend?: () => void;
};
type BuildApi = (method: string, path: string, request?: Request) => Promise<Answer>;

/** `secret` receives every credential before a caller can print an answer. */
export function buildApi(
  signIn: () => Promise<HostedCloudAccess>,
  secret: (value: string) => void,
): BuildApi {
  let access: HostedCloudAccess | undefined;
  return async (method, path, { body, key, onSend, signal = AbortSignal.timeout(10_000) } = {}) => {
    // A login token can expire before a long build ends.
    if (!access || (access.expiresAt && Date.parse(access.expiresAt) < Date.now() + 60_000))
      access = await signIn();
    [access.accessToken, ...(access.credentials ?? [])].forEach(secret);
    const url = new URL(`/v1/builds${path}`, access.cloudBaseUrl);
    const headers = {
      authorization: `Bearer ${access.accessToken}`,
      'content-type': 'application/json',
      ...(key && { 'Idempotency-Key': key }),
    };
    const init = { method, headers, body: body && JSON.stringify(body), signal };
    signal.throwIfAborted();
    onSend?.();
    const response = await fetchCloudApi(url, init);
    const value = asCloudRecord(await readBoundedCloudJson(response, MAX_SESSION_RESPONSE_BYTES));
    const token = asCloudRecord(value?.access)?.token;
    if (typeof token === 'string') secret(token);
    return { status: response.status, body: value, origin: url.origin };
  };
}

const PAYERS: Record<string, string> = {
  credit: 'Paid from your DeviceRouter balance. DeviceRouter charges you at most',
  sponsored: 'Covered by your Sponsored plan. You pay',
  provider_key: 'Paid by your own build account, which bills you. DeviceRouter charges you',
};

export type BuildQuote = {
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
  if (body.builders.length === 0) throw known('builder_unavailable');
  const offer = asCloudRecord(body.builders[0]);
  const { quoteId, builder, funding, routerUsdMicros: maxUsdMicros, maxMinutes } = offer ?? {};
  if (
    typeof quoteId !== 'string' ||
    typeof builder !== 'string' ||
    typeof funding !== 'string' ||
    !Object.hasOwn(PAYERS, funding) ||
    !isCount(maxUsdMicros) ||
    !isCount(maxMinutes)
  )
    throw unexpectedCloudApiAnswer(origin, status);
  return { quoteId, builder, funding, maxUsdMicros, maxMinutes };
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export function renderQuote({ funding, maxUsdMicros }: BuildQuote) {
  return `${PAYERS[funding]} ${formatUsdMicros(String(maxUsdMicros))}.`;
}

/** The exact quoted maximum, in a form that `--max-usd` accepts. */
export function quotedCap({ maxUsdMicros }: BuildQuote) {
  return maxUsdMicros > 0 ? formatUsdMicros(String(maxUsdMicros)).slice(1) : '0';
}

export function overBudget(quote: BuildQuote) {
  const { reason } = budgetExceeded;
  const cap = quotedCap(quote);
  const message = `This build does not fit in --max-usd. It can cost up to $${cap}.`;
  return new AppError('INVALID_ARGS', message, { reason, hint: `Use --max-usd ${cap} or more.` });
}

type MachineState =
  | { kind: 'quoted' }
  /** `uncertain`: a create got no clear answer, so a machine may exist without a known ID. */
  | { kind: 'creating'; uncertain: boolean }
  | { kind: 'starting'; id: string }
  | { kind: 'ready'; id: string; machine: BuildMachine }
  | { kind: 'lost'; id: string; failure: AppError }
  | { kind: 'stopping'; id: string }
  /** DeviceRouter accepted the stop. */
  | { kind: 'stopped'; id: string };

const HEARTBEAT_MS = 40_000;
const READY_MS = 300_000;
const CREATE_ATTEMPTS = 5;
const STOP_ATTEMPTS = 2;
// The CLI waits 10 seconds after Ctrl-C. A pending create, its repeat and two stops must fit.
const CANCELED_REQUEST_MS = 2_000;

/** Owns one build machine from the approved quote until DeviceRouter accepts its stop. */
export function buildMachine(
  api: BuildApi,
  quote: BuildQuote,
  context: Pick<BuildContext, 'signal' | 'started' | 'ended'>,
  maxUsdMicros?: string,
) {
  const { signal } = context;
  // Aborts when the machine is lost or stops.
  const over = new AbortController();
  const live = AbortSignal.any([signal, over.signal]);
  let state: MachineState = { kind: 'quoted' };
  let stopping: Promise<void> | undefined;

  // After Ctrl-C, the request in flight gets a short rest and each later one the same limit.
  const hurry = new AbortController();
  const rush = () => setTimeout(() => hurry.abort(), CANCELED_REQUEST_MS).unref();
  signal.addEventListener('abort', rush, { once: true });

  /** One request. No answer means that its effect is not known. */
  async function call(method: string, path: string, request?: Request, limitMs = 10_000) {
    const limit = signal.aborted
      ? AbortSignal.timeout(CANCELED_REQUEST_MS)
      : AbortSignal.any([hurry.signal, AbortSignal.timeout(limitMs)]);
    return await api(method, path, { ...request, signal: limit }).catch(() => undefined);
  }

  function lose(id: string, failure: AppError) {
    state = { kind: 'lost', id, failure };
    over.abort();
  }

  function observe(id: string, answer: Answer) {
    if (state.kind !== 'starting' && state.kind !== 'ready') return;
    const { status, body, origin } = answer;
    const own = body?.id === id && status < 500;
    // A refused start can answer 200, so the error comes before the HTTP status.
    if (own && body.error) return lose(id, refusal(answer));
    if (status === 404 || (own && (body.status === 'stopping' || body.status === 'stopped')))
      return lose(id, known('machine_lost')!);
    const access = own && status < 300 ? asCloudRecord(body.access) : undefined;
    if (state.kind === 'ready' || !access || body?.status !== 'ready') return;
    const { apiUrl, token } = access;
    if (!isCredentialEndpoint(apiUrl) || typeof token !== 'string' || !token.trim())
      return lose(id, unexpectedCloudApiAnswer(origin, status));
    state = { kind: 'ready', id, machine: { apiUrl, token } };
  }

  // A failed read says nothing about the machine, so a later read answers.
  async function read(id: string) {
    const answer = await call('GET', `/${id}`);
    if (answer) observe(id, answer);
  }

  async function keepAlive(id: string) {
    while (!over.signal.aborted) {
      await call('POST', `/${id}/heartbeat`);
      await read(id);
      await sleep(HEARTBEAT_MS, over.signal);
    }
  }

  /** Repeats the create with one key, so DeviceRouter starts one machine at most. */
  async function create(): Promise<string> {
    const creating = { kind: 'creating' as const, uncertain: false };
    state = creating;
    // The service takes no cap of 0. It refuses the quote if its payer changed.
    const cap = Number(maxUsdMicros) > 0 && { maxUsdMicros };
    let sent = false;
    const onSend = () => {
      if (!creating.uncertain) signal.throwIfAborted();
      sent = true;
    };
    const request = { body: { quoteId: quote.quoteId, ...cap }, key: randomUUID(), onSend };
    let refused = new AppError('COMMAND_FAILED', 'Could not reach DeviceRouter.');
    // After Ctrl-C, only a machine that may already exist is asked for again, and once.
    for (let left = CREATE_ATTEMPTS; left > 0 && (!signal.aborted || creating.uncertain); left--) {
      if (signal.aborted) left = 1;
      sent = false;
      const answer = await call('POST', '', request, 30_000);
      const id = answer?.body?.id;
      if (answer && isBuildId(id)) return accept(id, answer);
      const definite = definiteRefusal(answer, quote);
      refused = definite ?? refused;
      creating.uncertain ||= sent && !definite;
      if (definite && answer?.status !== 503) break;
      if (left > 1) await sleep(2_000, signal);
    }
    throw creating.uncertain
      ? new AppError('COMMAND_FAILED', 'DeviceRouter did not confirm the machine.')
      : asMachineError(discloseDispatch(refused, 'no'));
  }

  function accept(id: string, answer: Answer) {
    state = { kind: 'starting', id };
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
    throw known('builder_unavailable');
  }

  async function end(id: string) {
    over.abort();
    state = { kind: 'stopping', id };
    for (let left = STOP_ATTEMPTS; left > 0; left--) {
      const answer = await call('DELETE', `/${id}`);
      if (answer && (answer.status < 300 || answer.status === 404)) {
        state = { kind: 'stopped', id };
        return context.ended();
      }
      if (answer && answer.status < 500) return;
      if (left > 1) await sleep(1_000, signal);
    }
  }

  async function use<T>(work: (machine: BuildMachine, signal: AbortSignal) => Promise<T>) {
    const id = await create();
    const stop = () => (stopping ??= end(id));
    signal.addEventListener('abort', stop, { once: true });
    try {
      const machine = await ready(id);
      return await work(machine, live).catch(async (error: unknown) => {
        if (!live.aborted) await read(id);
        throw error;
      });
    } catch (error) {
      throw state.kind === 'lost' ? asMachineError(state.failure) : error;
    } finally {
      signal.removeEventListener('abort', stop);
      await stop();
    }
  }

  /** The final cost, or where it appears later. It never waits for one. */
  async function cost(): Promise<string | undefined> {
    if (!('id' in state) || quote.funding === 'provider_key') return;
    const answer = await call('GET', `/${state.id}`, undefined, 2_000);
    // A build is not billed by the second, so its charge has no such count.
    const value = { billedSeconds: 0, ...asCloudRecord(answer?.body?.charge) };
    const charge = readCloudCharge(value, []);
    if (charge?.status !== 'final')
      return 'Final cost: see Billing in the DeviceRouter dashboard (team owners).';
    const { usdMicros, waivedUsdMicros: covered } = charge;
    const plan = covered ? ` (${formatUsdMicros(covered)} covered by the plan)` : '';
    return `Cost: ${formatUsdMicros(usdMicros)}${plan}`;
  }

  return { use, cost };
}

function asMachineError({ code, message, details }: AppError) {
  return new BuildMachineError(code, message, details);
}

/** A refusal that proves this request started nothing. Any other answer leaves that open. */
function definiteRefusal(answer: Answer | undefined, quote: BuildQuote) {
  const { status = 0, body } = answer ?? {};
  if (!answer || status < 400) return;
  if (status >= 500 && body?.error !== 'builder_unavailable') return;
  const over = body?.error === budgetExceeded.reason;
  return over ? overBudget(quote) : refusal(answer);
}

/** The ID becomes a URL path segment, so it holds nothing that could change the route. */
function isBuildId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
}
