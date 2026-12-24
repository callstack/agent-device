import { type CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_REASONS,
  type CloudConnectionRecord,
} from './cloud-connection-record.ts';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';

export const HOSTED_READINESS_REASONS = {
  // The hosted session was not allocated, leased, or ready before the budget ran out; `details.stage` names the step.
  timeout: { reason: 'connect_timeout', commands: ['connect'] },
  // The caller interrupted connect before the hosted device was ready.
  cancelled: { reason: 'connect_cancelled', commands: ['connect'] },
  // The hosted daemon reports no single booted device that matches the allocation.
  targetMismatch: { reason: 'target_mismatch', commands: ['connect'] },
  // The hosted daemon cannot answer the readiness read for this platform.
  probeUnsupported: { reason: 'probe_unsupported', commands: ['connect'] },
  // The hosted daemon answered the readiness read with an invalid reply.
  probeInvalidReply: { reason: 'probe_invalid_reply', commands: ['connect'] },
} as const satisfies ReasonTable<'connect'>;

/** The stage a hosted connect failure names in `details.stage`. */
export type HostedConnectStage =
  | 'catalog'
  | 'readiness'
  | 'lock'
  | 'allocation'
  | 'attach'
  | 'renewal'
  | 'lease'
  | 'probe'
  | 'publish';

/**
 * The one connect budget from authentication to publication. The hosted broker enforces each
 * provider's own allocation limit, so this is the outer cap for every route.
 */
export const HOSTED_CONNECT_BUDGET_MS = 300_000;

/** The exit status of a connect that the caller interrupted. */
const CONNECT_CANCELLED_EXIT_CODE = 130;

type BudgetStop = { kind: 'deadline' } | { kind: 'cancel' };

/** One deadline and one signal for every wait of a hosted connect. */
export type ConnectBudget = {
  readonly signal: AbortSignal;
  elapsedMs(): number;
  /** Time since the connect started (`origin`), across a pause for the account; the reported ready time. */
  connectElapsedMs(): number;
  remainingMs(): number;
  totalMs(): number;
  /** Shortens the total budget. A longer total has no effect. */
  limitTo(totalMs: number): void;
  /** Throws the typed stop when the budget is spent or the caller cancelled. */
  assertOpen(stage: HostedConnectStage): void;
  /** The typed stop for an aborted budget, or undefined while it is open. */
  stopError(stage: HostedConnectStage | undefined, cause?: unknown): AppError | undefined;
  cancel(): void;
  dispose(): void;
};

export function startConnectBudget(options: {
  totalMs: number;
  cancel?: AbortSignal;
  /** The monotonic start of the connect, when this budget resumes one after a pause. */
  origin?: number;
}): ConnectBudget {
  const now = () => performance.now();
  const startedAt = now();
  const origin = options.origin ?? startedAt;
  const controller = new AbortController();
  let totalMs = options.totalMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (reason: BudgetStop) => {
    if (!controller.signal.aborted) controller.abort(reason);
    clearTimeout(timer);
  };
  const schedule = () => {
    clearTimeout(timer);
    const remaining = startedAt + totalMs - now();
    if (remaining <= 0) return stop({ kind: 'deadline' });
    timer = setTimeout(() => stop({ kind: 'deadline' }), remaining);
    timer.unref?.();
  };
  const onCancel = () => stop({ kind: 'cancel' });
  if (options.cancel?.aborted) onCancel();
  else options.cancel?.addEventListener('abort', onCancel, { once: true });
  if (!controller.signal.aborted) schedule();

  let currentStage: HostedConnectStage = 'allocation';
  const stopError: ConnectBudget['stopError'] = (stage = currentStage, cause) => {
    if (!controller.signal.aborted && startedAt + totalMs - now() > 0) return undefined;
    stop({ kind: 'deadline' });
    const reason = controller.signal.reason as BudgetStop | undefined;
    const cancelled = reason?.kind === 'cancel';
    const elapsedMs = Math.round(now() - startedAt);
    const causeReason = cause instanceof AppError ? cause.details?.reason : undefined;
    return new AppError(
      'COMMAND_FAILED',
      cancelled
        ? 'Connect was interrupted before the hosted device was ready.'
        : 'The hosted device was not ready before the connect deadline.',
      {
        reason: cancelled
          ? HOSTED_READINESS_REASONS.cancelled.reason
          : HOSTED_READINESS_REASONS.timeout.reason,
        stage,
        elapsedMs,
        budgetMs: totalMs,
        ...(typeof causeReason === 'string' ? { causeReason } : {}),
        hint: 'Run connect again to start a new request with a new budget.',
      },
      cause,
    );
  };

  return {
    signal: controller.signal,
    elapsedMs: () => Math.round(now() - startedAt),
    connectElapsedMs: () => Math.round(now() - origin),
    remainingMs: () => Math.max(0, Math.floor(startedAt + totalMs - now())),
    totalMs: () => totalMs,
    limitTo(next) {
      if (next >= totalMs || controller.signal.aborted) return;
      totalMs = next;
      schedule();
    },
    assertOpen(stage) {
      currentStage = stage;
      const error = stopError(stage);
      if (error) {
        stop({ kind: 'deadline' });
        throw error;
      }
    },
    stopError,
    cancel: onCancel,
    dispose() {
      clearTimeout(timer);
      options.cancel?.removeEventListener('abort', onCancel);
    },
  };
}

/**
 * The device a readiness read answered from. `name` and `osVersion` are what the device list
 * reported for it, when the probe selected it from that list.
 */
export type ProbedTarget = Readonly<{
  platform: CloudPlatform;
  id?: string;
  name?: string;
  osVersion?: string;
}>;

const MINT = Symbol('ready target');

/**
 * Proof that a fresh guest read succeeded on the bound route, target and lease of one generation.
 * The class is nominal and only this module can construct it, so only a probed target commits.
 */
export class ReadyTarget {
  readonly #proof = MINT;
  readonly generation: string;
  readonly sessionId: string;
  readonly transport: CloudSessionBinding['transport'];
  readonly target: ProbedTarget;
  readonly leaseId: string | undefined;
  readonly elapsedMs: number;

  constructor(token: typeof MINT, proof: Omit<ReadyTarget, never>) {
    if (token !== MINT) throw connectionChanged();
    this.generation = proof.generation;
    this.sessionId = proof.sessionId;
    this.transport = proof.transport;
    this.target = Object.freeze({ ...proof.target });
    this.leaseId = proof.leaseId;
    this.elapsedMs = proof.elapsedMs;
    Object.freeze(this);
  }

  static isMinted(value: ReadyTarget): boolean {
    return #proof in value && value.#proof === MINT;
  }
}

/** Mints the proof after the probe answered and the generation still owns the record. */
export function mintReadyTarget(
  record: CloudConnectionRecord,
  observed: {
    binding: CloudSessionBinding;
    target: ProbedTarget;
    leaseId?: string;
    budget: ConnectBudget;
  },
): ReadyTarget {
  const { binding, budget } = observed;
  if (
    record.phase === 'closing' ||
    !record.id ||
    binding.id !== record.id ||
    binding.generation !== record.generation
  ) {
    throw connectionChanged();
  }
  budget.assertOpen('probe');
  return new ReadyTarget(MINT, {
    generation: record.generation,
    sessionId: record.id,
    transport: binding.transport,
    target: observed.target,
    leaseId: observed.leaseId,
    elapsedMs: budget.connectElapsedMs(),
  });
}

function connectionChanged(): AppError {
  return cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
}

/** The exit status of a failed command: a cancelled connect exits like an interrupted process. */
export function exitCodeForFailure(error: AppError): number {
  return error.details?.reason === HOSTED_READINESS_REASONS.cancelled.reason
    ? CONNECT_CANCELLED_EXIT_CODE
    : 1;
}
