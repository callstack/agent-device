import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { emitDiagnostic, getRequestSignal, runnerRuntimeSlot } from './host.ts';
import type { RunnerCommand } from './runner-contract.ts';

// Caps how many times one daemon request may pay for a full runner recycle
// (invalidate + fresh xcodebuild boot, ~25s each). The #1105 wedge showed a
// single press request doing TWO full recycles before the client envelope
// killed the daemon: after one recycle the screen is proven hostile to
// capture, so the request must fail fast with an actionable hint instead of
// burning another boot. The request's FIRST boot (cold daemon) is not a
// recycle and stays free.
const MAX_RUNNER_RECYCLES_PER_REQUEST = 1;
const LEDGER_ENTRY_TTL_MS = 10 * 60_000;
const LEDGER_MAX_ENTRIES = 512;

/** A registered request's own signal, so a request that reuses its ID starts with a clean entry. */
type RunnerRecycleLedgerKey = AbortSignal | string;

type RunnerStartupFailure = { error: AppError; blocksNewStart: boolean };

type RunnerRecycleLedgerEntry = {
  touchedSession: boolean;
  recycles: number;
  startupFailures?: Map<string, RunnerStartupFailure>;
  lastAtMs: number;
};

const LEDGER_SLOT = Symbol('apple-runner-recycle-ledger');
const ledgerEntries = (): Map<RunnerRecycleLedgerKey, RunnerRecycleLedgerEntry> =>
  runnerRuntimeSlot(LEDGER_SLOT, () => new Map<RunnerRecycleLedgerKey, RunnerRecycleLedgerEntry>());

/** A stopped build exits like a failed one, and its fence can lift before it exits. */
export const stoppedRunnerBuilds = new WeakSet<object>();

type FailedBuilds = Map<string, ConstructorParameters<typeof AppError>>;
const failedBuilds = new WeakMap<AbortSignal, FailedBuilds>();

/** Keyed by the request's signal, so its queued builds share a record that no other request sees. */
export function failedRunnerBuildsOf(
  buildRequest: AbortSignal | undefined,
): FailedBuilds | undefined {
  if (!buildRequest) return undefined;
  const builds: FailedBuilds = failedBuilds.get(buildRequest) ?? new Map();
  failedBuilds.set(buildRequest, builds);
  return builds;
}

/** Requests are the recycle scope; direct calls without a request fall back to the command id. */
export function runnerRecycleLedgerKey(
  options: { requestId?: string },
  command: Pick<RunnerCommand, 'commandId'>,
): RunnerRecycleLedgerKey | undefined {
  const signal = getRequestSignal(options.requestId);
  if (signal) return signal;
  const requestId = options.requestId?.trim();
  if (requestId) return `request:${requestId}`;
  const commandId = command.commandId?.trim();
  if (commandId) return `command:${commandId}`;
  return undefined;
}

/** Marks that this request has used a runner session (so a later boot counts as a recycle). */
export function markRunnerRequestTouchedSession(key: RunnerRecycleLedgerKey | undefined): void {
  if (!key) return;
  const entry = readEntry(key);
  entry.touchedSession = true;
  writeEntry(key, entry);
}

export function hasRunnerRequestTouchedSession(key: RunnerRecycleLedgerKey | undefined): boolean {
  if (!key) return false;
  return ledgerEntries().get(key)?.touchedSession === true;
}

/**
 * Checks whether a request may attempt a recycle boot. The caller must pair a
 * successful boot with `commitRunnerRecycle`; failed boots stay free so a
 * transient xcodebuild/simulator startup failure does not spend the request's
 * only hostile-screen recovery slot.
 */
export function tryBeginRunnerRecycle(key: RunnerRecycleLedgerKey | undefined): boolean {
  if (!key) return true;
  const entry = readEntry(key);
  if (entry.recycles >= MAX_RUNNER_RECYCLES_PER_REQUEST) {
    writeEntry(key, entry);
    return false;
  }
  writeEntry(key, entry);
  return true;
}

/** Consumes one recycle after the replacement runner has booted successfully. */
export function commitRunnerRecycle(key: RunnerRecycleLedgerKey | undefined): void {
  if (!key) return;
  const entry = readEntry(key);
  entry.recycles += 1;
  writeEntry(key, entry);
}

/**
 * Records the first start failure on this device that the request has no time left to retry: a
 * physical start that spent its startup window, or a restart that ran out of request time. Neither
 * is resent; only the physical start also keeps later steps of the request from a new start.
 */
export function recordRunnerStartupFailure(
  key: RunnerRecycleLedgerKey | undefined,
  deviceId: string,
  failure: RunnerStartupFailure,
): void {
  if (!key) return;
  const entry = readEntry(key);
  (entry.startupFailures ??= new Map()).set(deviceId, failure);
  writeEntry(key, entry);
}

export function readRunnerStartupFailure(
  key: RunnerRecycleLedgerKey | undefined,
  deviceId: string,
): RunnerStartupFailure | undefined {
  if (!key) return undefined;
  return ledgerEntries().get(key)?.startupFailures?.get(deviceId);
}

export function buildRunnerRecycleBudgetExhaustedError(
  command: Pick<RunnerCommand, 'command' | 'commandId'>,
  options: { requestId?: string; logPath?: string },
): AppError {
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_runner_recycle_budget_exhausted',
    data: {
      command: command.command,
      commandId: command.commandId,
      requestId: options.requestId,
      maxRecycles: MAX_RUNNER_RECYCLES_PER_REQUEST,
    },
  });
  return discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      `iOS runner was already restarted during this request and "${command.command}" still failed, so agent-device stopped instead of paying for another runner boot.`,
      {
        command: command.command,
        commandId: command.commandId,
        recovery: 'runner_recycle_budget_exhausted',
        // This path only knows that a restart was already spent, never why the
        // runner failed. Naming the heavy-screen case as the cause sent people
        // to change screens when the runner had in fact failed to install.
        hint: 'Check the runner log for the underlying failure before retrying — a provisioning or code-signing error there means the runner cannot install on this device, and no retry will help. If the runner is healthy, the current screen is likely too heavy or animating for accessibility capture: the app session is preserved, so run `screenshot` for visual truth and interact by coordinates, or navigate to another screen.',
        logPath: options.logPath,
      },
    ),
    'no',
  );
}

/**
 * @internal Test isolation hook for process-global runner recycle accounting.
 */
export function resetRunnerRecycleLedgerForTests(): void {
  ledgerEntries().clear();
}

function readEntry(key: RunnerRecycleLedgerKey): RunnerRecycleLedgerEntry {
  pruneLedger();
  return ledgerEntries().get(key) ?? { touchedSession: false, recycles: 0, lastAtMs: Date.now() };
}

function writeEntry(key: RunnerRecycleLedgerKey, entry: RunnerRecycleLedgerEntry): void {
  entry.lastAtMs = Date.now();
  ledgerEntries().delete(key);
  ledgerEntries().set(key, entry);
}

function pruneLedger(): void {
  const cutoff = Date.now() - LEDGER_ENTRY_TTL_MS;
  for (const [key, entry] of ledgerEntries()) {
    if (entry.lastAtMs < cutoff) ledgerEntries().delete(key);
  }
  while (ledgerEntries().size > LEDGER_MAX_ENTRIES) {
    const oldest = ledgerEntries().keys().next().value;
    if (oldest === undefined) break;
    ledgerEntries().delete(oldest);
  }
}
