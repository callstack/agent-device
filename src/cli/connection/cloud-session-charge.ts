import { AppError } from '@agent-device/kernel/errors';
import { openScope, sleep } from '@agent-device/host-kit/retry';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  containsCloudCredential,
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

export function checkStopError(body: Record<string, unknown>, credentials: readonly string[]) {
  if (!body.stopError) return;
  const fallback = new AppError(
    'COMMAND_FAILED',
    'The provider refused to stop the cloud session.',
  );
  const message = body.message ?? asCloudRecord(body.stopError)?.message;
  if (typeof message !== 'string' || !message.trim() || message.length > 512) throw fallback;
  throw withholdRevealingProse(
    recordCloudServerProse(new AppError('COMMAND_FAILED', message), [message], fallback),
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

export async function pollCloudCharge(
  id: string,
  read: (signal: AbortSignal) => Promise<CloudCharge | bigint>,
  mode: 'stop' | 'lookup',
) {
  const scope = openScope(undefined, { maxMs: 120_000, expired: () => new CloudStopPending(id) });
  let delay = mode === 'stop' ? 2000 : 0;
  let backoff = 2000;
  try {
    for (;;) {
      if (delay) await sleep(delay, scope.signal);
      const receipt = await scope.commit(() => read(scope.signal));

      if (typeof receipt !== 'bigint' && (mode === 'lookup' || receipt.status !== 'pending'))
        return scope.commit(() => receipt);
      if (delay) backoff = Math.min(30000, backoff * 2);
      delay =
        typeof receipt === 'bigint'
          ? Math.max(backoff, Number(receipt > 120000n ? 120000n : receipt))
          : backoff;
    }
  } catch (error) {
    scope.signal.throwIfAborted();
    throw error;
  } finally {
    scope.close();
  }
}

export function renderCharge(id: string, charge: CloudCharge): string {
  if (charge.status === 'pending') return `Cost: unresolved (session ${id})`;
  const by = charge.finalBy
    ? `, final by ${charge.finalBy.replace(/:00\.000Z$/, 'Z').replace(/\.000Z$/, 'Z')}`
    : '';
  const waived = charge.waivedUsd === undefined ? '' : `, $${charge.waivedUsd} waived`;
  return `Cost: $${charge.usd} (${charge.status}${by})${waived}`;
}
