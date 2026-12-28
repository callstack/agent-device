import type { CommandTimeoutBudget, CommandTimeoutPolicy } from './types.ts';

// Request-envelope constants, relocated from src/daemon/request-timeouts.ts when
// timeout policy joined the descriptor registry (ADR 0008): the envelopes are now
// declared per command on the descriptors, so their values live beside them.

const DAEMON_REQUEST_TIMEOUT_MS = 90_000;

// Covers the install/reinstall/uninstall route's worst-case ledger plus the daemon-result margin.
// Proven by the ledger test: `test/integration/provider-scenarios/install-timeout-ledger.test.ts`.
export const INSTALL_REQUEST_TIMEOUT_MS = 480_000;

// Adds room for install-from-source URL materialization before the same platform install ledgers.
export const INSTALL_SOURCE_REQUEST_TIMEOUT_MS = 600_000;

// Margin over a daemon-side budget so the daemon's own timeout result (with
// diagnostics) wins the race against the client envelope. Never shrinks the
// envelope below the command's declared base.
export const REQUEST_TIMEOUT_BUDGET_MARGIN_MS = 30_000;

/**
 * The source-install work budget the daemon enforces from admission (#4441,
 * decisions 6827686874/6856998913): readiness, download, extraction and
 * installation share one remaining budget, so the daemon deadline is the
 * 600 s client envelope less the result margin.
 */
export const INSTALL_SOURCE_DAEMON_DEADLINE_MS =
  INSTALL_SOURCE_REQUEST_TIMEOUT_MS - REQUEST_TIMEOUT_BUDGET_MARGIN_MS;

/**
 * The worst case the deploy ledger (identity reads, extraction, upload, install) may still spend
 * after source materialization — the deploy share of the old combined 450 s install ledger, proven
 * phase by phase by the same ledger test. A source install reserves it inside the daemon's work
 * budget (#4441, decisions 6827686874/6856998913): materialization may run only until the
 * request's earliest registered deadline less this reserve, so readiness, materialization and the
 * deploy ledger still finish before the result deadline. Readiness is excluded (the ledger test
 * bounds its worst case separately): the daemon derives the cutoff after
 * `ensureReady` has already consumed its share, and charging it twice leaves a cold-boot route a
 * zero-second cutoff that fails the install before a byte is fetched. Standalone materialization
 * keeps its own 600 s aggregate instead.
 */
export const INSTALL_SOURCE_DEPLOY_LEDGER_RESERVE_MS = 320_000;

/**
 * Both `wait` and `alert wait` add the daemon-result margin to the requested window.
 * Above 2^31-1 ms Node fires the request timer after just 1 ms.
 */
export const MAX_ARMABLE_WAIT_WINDOW_MS = 2_147_483_647 - REQUEST_TIMEOUT_BUDGET_MARGIN_MS;

export function parseTimeout(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Daemon-side runner budget for `prepare` without `--timeout` (`readPrepareIosRunnerTimeoutMs`). */
export const PREPARE_STARTUP_BUDGET_MS = 240_000;

export const PREPARE_REQUEST_TIMEOUT_MS =
  PREPARE_STARTUP_BUDGET_MS + REQUEST_TIMEOUT_BUDGET_MARGIN_MS;

/**
 * How long a lease lifecycle provider may spend allocating one lease (cloud
 * device allocation: BrowserStack iOS ~45–90s, AWS remote access ~2 min to
 * RUNNING). Handed to providers as `LeaseLifecycleContext.deadline`; the
 * client's `lease_allocate` envelope derives from it so they cannot drift.
 */
export const LEASE_ALLOCATION_BUDGET_MS = 300_000;

export const LEASE_ALLOCATE_REQUEST_TIMEOUT_MS =
  LEASE_ALLOCATION_BUDGET_MS + REQUEST_TIMEOUT_BUDGET_MARGIN_MS;

/**
 * The timeout policy most commands share: standard envelope, no user-supplied
 * budget, and a daemon reset on timeout (a hung request usually means daemon
 * state is suspect). Referenced explicitly by each descriptor — required, not
 * inherited — so adding a command forces a decision (ADR 0008). Also the
 * fallback for command names outside the registry (internal probes, unknown
 * commands), which matches the old hand lists: not listed meant default
 * envelope + reset-daemon.
 */
export const DEFAULT_TIMEOUT_POLICY: CommandTimeoutPolicy = {
  budget: { source: 'none' },
  envelopeMs: DAEMON_REQUEST_TIMEOUT_MS,
  onTimeout: 'reset-daemon',
};

/** Composite work gets 60 seconds; its client envelope keeps 30 seconds for the result. */
const COMPOSITE_TIMEOUT_POLICY: CommandTimeoutPolicy = {
  ...DEFAULT_TIMEOUT_POLICY,
  daemonDeadlineMs: 60_000,
};

export const COMPOSITE_TIMEOUT_POLICIES = {
  batch: COMPOSITE_TIMEOUT_POLICY,
  replay: {
    ...COMPOSITE_TIMEOUT_POLICY,
    budget: { source: 'flag', envelope: 'margin' },
  },
} satisfies Record<'batch' | 'replay', CommandTimeoutPolicy>;

/**
 * Covers the fold route's worst-case ledger (display inventory, fold-helper preparation, HID
 * dispatch, hinge settle reads, and the lit-panel reads, which a named pose repeats until its
 * deadline) plus the daemon-result margin. Proven by the ledger test for a default-set simulator,
 * for both a custom trajectory and a named pose: `test/integration/provider-scenarios/ios-fold.test.ts`.
 * A scoped-set simulator reads its two display inventories through the guest helper, at most 15s
 * each instead of 5s, and still fits.
 */
const FOLD_REQUEST_TIMEOUT_MS = 255_000;

export const FOLD_TIMEOUT_POLICY: CommandTimeoutPolicy = {
  budget: { source: 'none' },
  envelopeMs: FOLD_REQUEST_TIMEOUT_MS,
  onTimeout: 'reset-daemon',
};

/**
 * A first iOS open can boot a simulator that was never used, build the Apple runner and launch it.
 * Each step has its own shorter limit (`DEFAULT_RUNNER_START_BUDGET_MS`, the boot wait), so the
 * request must not end first.
 */
const FIRST_IOS_OPEN_REQUEST_TIMEOUT_MS = 600_000;

export const OPEN_TIMEOUT_POLICY: CommandTimeoutPolicy = {
  ...DEFAULT_TIMEOUT_POLICY,
  // --timeout is a startup budget: it reaches the Simulator boot wait (#2324).
  budget: { source: 'flag', envelope: 'margin' },
  iosEnvelopeMs: FIRST_IOS_OPEN_REQUEST_TIMEOUT_MS,
};

type BoundedTimeoutPolicy = CommandTimeoutPolicy & { envelopeMs: number };
type FlagTimeoutBudget = Extract<CommandTimeoutBudget, { source: 'flag' }>;
type RequestTimeoutInput = Readonly<{
  positionals?: string[];
  flags?: Readonly<{
    timeoutMs?: number;
    settle?: boolean;
    waitMs?: number;
    platform?: string;
  }>;
}>;

/** Resolves the request envelope from its declared policy and user-supplied budget. */
export function resolveCommandRequestTimeoutMs(
  policy: CommandTimeoutPolicy,
  input: RequestTimeoutInput,
): number | undefined {
  if (policy.envelopeMs === 'unbounded') return undefined;
  const daemonBudgetMs = resolveCommandDaemonTimeoutMs(policy, input);
  if (daemonBudgetMs !== undefined) return daemonBudgetMs + REQUEST_TIMEOUT_BUDGET_MARGIN_MS;
  const { platform, timeoutMs } = input.flags ?? {};
  const usesDefaultIosLimit =
    (platform === 'ios' || platform === 'apple') && timeoutMs === undefined;
  const boundedPolicy: BoundedTimeoutPolicy = {
    ...policy,
    envelopeMs: (usesDefaultIosLimit && policy.iosEnvelopeMs) || policy.envelopeMs,
  };
  return (
    resolvePositionalBudgetTimeoutMs(boundedPolicy, input.positionals ?? []) ??
    resolveFlagBudgetTimeoutMs(boundedPolicy, input.flags) ??
    boundedPolicy.envelopeMs
  );
}

/**
 * How long the daemon may work on a request before its client envelope expires, less the margin
 * that lets the daemon's own result win that race. For a command with an enforced daemon deadline
 * this is that deadline.
 */
export function resolveCommandDaemonBudgetMs(
  policy: CommandTimeoutPolicy,
  input: RequestTimeoutInput,
): number | undefined {
  const envelopeMs = resolveCommandRequestTimeoutMs(policy, input);
  return envelopeMs === undefined ? undefined : envelopeMs - REQUEST_TIMEOUT_BUDGET_MARGIN_MS;
}

/** Resolves an enforced daemon request deadline, when the command declares one. */
export function resolveCommandDaemonTimeoutMs(
  policy: CommandTimeoutPolicy,
  input: RequestTimeoutInput,
): number | undefined {
  if (policy.daemonDeadlineMs === undefined) return undefined;
  return policy.budget.source === 'flag' && typeof input.flags?.timeoutMs === 'number'
    ? input.flags.timeoutMs
    : policy.daemonDeadlineMs;
}

function resolvePositionalBudgetTimeoutMs(
  policy: BoundedTimeoutPolicy,
  positionals: string[],
): number | undefined {
  if (policy.budget.source !== 'positional-parser') return undefined;
  const budgetMs = policy.budget.parser(positionals);
  return budgetMs === null ? undefined : widenToUserBudget(policy, budgetMs);
}

function resolveFlagBudgetTimeoutMs(
  policy: BoundedTimeoutPolicy,
  flags: RequestTimeoutInput['flags'],
): number | undefined {
  if (policy.budget.source !== 'flag') return undefined;
  if (policy.budget.envelope === 'widen') {
    return resolveWideningFlagBudget(policy, policy.budget, flags);
  }
  if (policy.budget.envelope === 'margin') {
    return resolveMarginEnvelopeTimeoutBudget(policy, flags);
  }
  return typeof flags?.timeoutMs === 'number' ? flags.timeoutMs : policy.envelopeMs;
}

/**
 * The `--timeout` budget, widened again for a `--wait` budget. A wait is work the command does
 * before its own startup budget can even begin — the device is still somebody else's — so it
 * extends the envelope rather than eating into it. With no wait this is exactly the margin
 * envelope `--timeout` has always produced.
 */
function resolveMarginEnvelopeTimeoutBudget(
  policy: BoundedTimeoutPolicy,
  flags: RequestTimeoutInput['flags'],
): number {
  const startupEnvelopeMs =
    typeof flags?.timeoutMs === 'number'
      ? widenToUserBudget(policy, flags.timeoutMs)
      : policy.envelopeMs;
  return typeof flags?.waitMs === 'number'
    ? widenPastBaseEnvelope({ ...policy, envelopeMs: startupEnvelopeMs }, flags.waitMs)
    : startupEnvelopeMs;
}

function resolveWideningFlagBudget(
  policy: BoundedTimeoutPolicy,
  budget: FlagTimeoutBudget,
  flags: RequestTimeoutInput['flags'],
): number {
  if (flags?.settle !== true) return policy.envelopeMs;
  const budgetMs = typeof flags.timeoutMs === 'number' ? flags.timeoutMs : budget.defaultBudgetMs;
  return typeof budgetMs === 'number' ? widenPastBaseEnvelope(policy, budgetMs) : policy.envelopeMs;
}

function widenToUserBudget(policy: BoundedTimeoutPolicy, budgetMs: number): number {
  return Math.max(policy.envelopeMs, budgetMs + REQUEST_TIMEOUT_BUDGET_MARGIN_MS);
}

function widenPastBaseEnvelope(policy: BoundedTimeoutPolicy, budgetMs: number): number {
  return Math.max(
    policy.envelopeMs,
    policy.envelopeMs + budgetMs + REQUEST_TIMEOUT_BUDGET_MARGIN_MS,
  );
}
