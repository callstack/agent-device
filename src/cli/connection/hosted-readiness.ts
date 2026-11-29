import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_REASONS,
  readCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from './cloud-connection-record.ts';
import { saveReadinessReceipt } from './cloud-readiness-receipt.ts';
import type {
  CloudSessionBinding,
  RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';

export const HOSTED_READINESS_REASONS = {
  // The hosted session was not allocated or did not answer before the connect budget ran out.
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
export type HostedConnectStage = 'lock' | 'allocation' | 'lease' | 'probe';

/** Total connect budget from authentication to the readiness reply. */
export const OWNER_POOL_CONNECT_BUDGET_MS = 300_000;
export const PAID_CONNECT_BUDGET_MS = 240_000;

/** The exit status of a connect that the caller interrupted. */
const CONNECT_CANCELLED_EXIT_CODE = 130;

export type HostedConnectionPhase = 'absent' | 'pending' | 'bound' | 'committed' | 'closing';
export type HostedConnectionEvent =
  | 'reserve'
  | 'bind'
  | 'commit'
  | 'refuse'
  | 'cancel'
  | 'deadline';

/**
 * The transitions `connect` enforces for one CLI connection generation (ADR 0040). `bound` is an
 * in-process state: the record on disk stays `pending` until the owner commits it. `committed` and
 * `closing` end this owner's part; disconnect and expiry belong to the teardown owner.
 */
const HOSTED_CONNECTION_TRANSITIONS = {
  absent: { reserve: 'pending' },
  pending: {
    reserve: 'pending',
    bind: 'bound',
    refuse: 'closing',
    cancel: 'closing',
    deadline: 'closing',
  },
  bound: { commit: 'committed', refuse: 'closing', cancel: 'closing', deadline: 'closing' },
  committed: {},
  closing: {},
} as const satisfies Record<
  HostedConnectionPhase,
  Partial<Record<HostedConnectionEvent, HostedConnectionPhase>>
>;

function nextHostedConnectionPhase(
  phase: HostedConnectionPhase,
  event: HostedConnectionEvent,
): HostedConnectionPhase {
  const row: Partial<Record<HostedConnectionEvent, HostedConnectionPhase>> =
    HOSTED_CONNECTION_TRANSITIONS[phase];
  const next = row[event];
  if (next === undefined) {
    throw new AppError('COMMAND_FAILED', 'The hosted connection cannot take this transition.', {
      phase,
      event,
    });
  }
  return next;
}

/** One connection generation as this process drives it. */
export type HostedConnectionMachine = {
  readonly phase: HostedConnectionPhase;
  send(event: HostedConnectionEvent): HostedConnectionPhase;
};

export function startHostedConnectionMachine(
  generation: string,
  phase: HostedConnectionPhase,
): HostedConnectionMachine {
  let current = phase;
  return {
    get phase() {
      return current;
    },
    send(event) {
      const next = nextHostedConnectionPhase(current, event);
      emitDiagnostic({
        level: 'debug',
        phase: 'hosted_connection_transition',
        data: { actor: 'cli-connect', generation, event, from: current, to: next },
      });
      current = next;
      return next;
    },
  };
}

type BudgetStop = { kind: 'deadline' } | { kind: 'cancel' };

/** One deadline and one signal for every wait of a hosted connect. */
export type ConnectBudget = {
  readonly signal: AbortSignal;
  elapsedMs(): number;
  remainingMs(): number;
  /** Shortens the total budget. A longer total has no effect. */
  limitTo(totalMs: number): void;
  /** Throws the typed stop when the budget is spent or the caller cancelled. */
  assertOpen(stage: HostedConnectStage): void;
  /** The typed stop for an aborted budget, or undefined while it is open. */
  stopError(stage: HostedConnectStage, cause?: unknown): AppError | undefined;
  dispose(): void;
};

export function startConnectBudget(options: {
  totalMs: number;
  cancel?: AbortSignal;
}): ConnectBudget {
  const now = () => performance.now();
  const startedAt = now();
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

  const stopError: ConnectBudget['stopError'] = (stage, cause) => {
    if (!controller.signal.aborted && startedAt + totalMs - now() > 0) return undefined;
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
        hint: cancelled
          ? 'Run connect again to start a new request. Connect ended the allocation it could find.'
          : 'Run connect again with the same options. A new attempt starts a new budget.',
      },
      cause,
    );
  };

  return {
    signal: controller.signal,
    elapsedMs: () => Math.round(now() - startedAt),
    remainingMs: () => Math.max(0, Math.floor(startedAt + totalMs - now())),
    limitTo(next) {
      if (next >= totalMs || controller.signal.aborted) return;
      totalMs = next;
      schedule();
    },
    assertOpen(stage) {
      const error = stopError(stage);
      if (error) {
        stop({ kind: 'deadline' });
        throw error;
      }
    },
    stopError,
    dispose() {
      clearTimeout(timer);
      options.cancel?.removeEventListener('abort', onCancel);
    },
  };
}

/** The device a readiness read answered from. */
export type ProbedTarget = Readonly<{ platform: 'ios' | 'android'; id: string }>;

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
  /** Null when a restarted process lost the original monotonic start. */
  readonly elapsedMs: number | null;

  constructor(
    token: typeof MINT,
    proof: Omit<ReadyTarget, 'elapsedMs'> & { elapsedMs: number | null },
  ) {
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
    resumed: boolean;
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
    elapsedMs: observed.resumed ? null : budget.elapsedMs(),
  });
}

/**
 * The only write of a `committed` hosted record. A generation commits only with its ready target,
 * and only when the state it publishes names the same session, route and lease the probe used. It
 * commits the record as it stands on disk, so fields the binding wrote, such as the hosted lease
 * id, stay. The receipt is saved first when the hosted broker negotiated readiness.
 */
export function publishCommittedConnection(
  location: ConnectionLocation,
  ready: ReadyTarget,
  state: RemoteConnectionState,
): CloudConnectionRecord {
  const record = readCloudConnection(location);
  const binding = state.cloudSession;
  if (
    !ReadyTarget.isMinted(ready) ||
    !record ||
    record.phase !== 'pending' ||
    record.brokerReleased ||
    ready.generation !== record.generation ||
    ready.sessionId !== record.id ||
    binding?.generation !== ready.generation ||
    binding.id !== ready.sessionId ||
    binding.transport !== ready.transport ||
    state.leaseId !== ready.leaseId ||
    (state.platform !== undefined && state.platform !== ready.target.platform)
  ) {
    throw connectionChanged();
  }
  if (record.readiness === 1 && record.accountBinding !== undefined) {
    saveReadinessReceipt(location.stateDir, {
      origin: record.origin,
      id: ready.sessionId,
      key: record.generation,
      elapsedMs: ready.elapsedMs,
      accountBinding: record.accountBinding,
    });
  }
  const { staged: _staged, ...rest } = record;
  const committed: CloudConnectionRecord = {
    ...rest,
    phase: 'committed',
    ...(ready.leaseId === undefined ? { target: { ...ready.target } } : {}),
  };
  writeCloudConnection(location, committed);
  return committed;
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
