import { AppError } from '@agent-device/kernel/errors';
import { sleep } from '@agent-device/host-kit/retry';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  containsCloudCredential,
  readCloudServerText,
  recordCloudServerProse,
  withholdRevealingProse,
} from '../cloud-response.ts';

export const pendingCharge = {
  status: 'pending',
  usd: null,
  usdMicros: null,
  billedSeconds: null,
} as const;
export type CloudCharge =
  | typeof pendingCharge
  | {
      status: 'provisional' | 'final';
      usd: number;
      usdMicros: string;
      billedSeconds: number;
      finalBy?: string;
      waivedUsd?: number;
      waivedUsdMicros?: string;
    };

function amount(usd: unknown, micros: unknown) {
  return typeof usd === 'number' &&
    Number.isFinite(usd) &&
    usd >= 0 &&
    typeof micros === 'string' &&
    /^\d{1,20}$/.test(micros)
    ? { usd, usdMicros: micros }
    : undefined;
}

export function readCloudCharge(
  value: unknown,
  credentials: readonly string[],
): CloudCharge | undefined {
  const charge = asCloudRecord(value);
  if (!charge) return;
  if (charge.status === 'pending') return pendingCharge;
  const { status, usd, usdMicros, billedSeconds, finalBy, waivedUsd, waivedUsdMicros } = charge;
  if (status !== 'provisional' && status !== 'final') return;
  if (
    typeof billedSeconds !== 'number' ||
    !Number.isSafeInteger(billedSeconds) ||
    billedSeconds < 0
  )
    return;
  const cost = amount(usd, usdMicros);
  if (!cost) return;
  const result: CloudCharge = { status, ...cost, billedSeconds };
  if (finalBy !== undefined) {
    const timestamp = canonicalCloudTimestamp(finalBy);
    if (!timestamp) return;
    result.finalBy = timestamp;
  }
  if (waivedUsd !== undefined || waivedUsdMicros !== undefined) {
    const waived = amount(waivedUsd, waivedUsdMicros);
    if (!waived) return;
    result.waivedUsd = waived.usd;
    result.waivedUsdMicros = waived.usdMicros;
  }
  return containsCloudCredential(result, credentials) ? undefined : result;
}

/** The provider refused to stop the session. Its message, when safe, says what to do. */
export class CloudStopRefused extends AppError {}

export function checkStopError(body: Record<string, unknown>, credentials: readonly string[]) {
  if (!body.stopError) return;
  const fallback = new CloudStopRefused(
    'COMMAND_FAILED',
    'The provider refused to stop the cloud session.',
  );
  const message = readCloudServerText(body.message ?? asCloudRecord(body.stopError)?.message);
  if (!message) throw fallback;
  throw withholdRevealingProse(
    recordCloudServerProse(new CloudStopRefused('COMMAND_FAILED', message), [message], fallback),
    credentials,
  );
}

export class CloudStopPending extends AppError {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super('COMMAND_FAILED', 'The cloud session stop is still pending.', {
      hint: 'Retry agent-device disconnect.',
    });
    this.sessionId = sessionId;
  }
}

/**
 * One broker answer about a session: `active` still runs, `ending` has a stop in progress, `ended`
 * confirms release, and `busy` is a database timeout. `retryAfterMs` is the requested delay.
 */
export type CloudSessionObservation = {
  id: string;
  phase: 'active' | 'ending' | 'ended' | 'busy';
  charge?: CloudCharge;
  retryAfterMs?: number;
};

const SETTLE_BUDGET_MS = 120_000;

type SettledWhen = (observation: CloudSessionObservation) => boolean;
/** The broker answered the stop: the session runs or ended. */
export const stopSettled: SettledWhen = ({ phase }) => phase === 'active' || phase === 'ended';
/** The session runs, or it ended with a resolved charge. */
export const chargeSettled: SettledWhen = ({ phase, charge }) =>
  phase === 'active' || (phase === 'ended' && charge?.status !== 'pending');

/** Reads the session with backoff until `settled` holds, within two minutes. */
export async function settleCloudSession(
  first: CloudSessionObservation,
  read: () => Promise<CloudSessionObservation>,
  settled: SettledWhen,
): Promise<CloudSessionObservation> {
  const deadline = performance.now() + SETTLE_BUDGET_MS;
  let last = first;
  for (let backoff = 2000; !settled(last); backoff = Math.min(30_000, backoff * 2)) {
    const delay = Math.max(backoff, last.retryAfterMs ?? 0);
    if (delay >= deadline - performance.now()) break;
    await sleep(delay);
    const next = await read();
    // A database timeout keeps what the broker last confirmed.
    last = next.phase === 'busy' ? { ...last, retryAfterMs: next.retryAfterMs } : next;
  }
  return last;
}

function dollars(micros: string): string {
  const value = BigInt(micros);
  const fraction = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `$${value / 1_000_000n}${fraction ? `.${fraction}` : ''}`;
}

export function renderCharge(id: string, charge: CloudCharge): string {
  if (charge.status === 'pending') return `Cost: unresolved (session ${id})`;
  const by = charge.finalBy
    ? `, final by ${charge.finalBy.replace(/:00\.000Z$/, 'Z').replace(/\.000Z$/, 'Z')}`
    : '';
  const waived = charge.waivedUsdMicros ? `, ${dollars(charge.waivedUsdMicros)} waived` : '';
  return `Cost: ${dollars(charge.usdMicros)} (${charge.status}${by})${waived}`;
}
