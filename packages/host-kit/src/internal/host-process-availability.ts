import { isCommandTimeoutError, runCmd, withoutCommandExecutorOverride } from './exec.ts';
import type { IdentityReadRequest } from './host-process-types.ts';
import {
  ERRNO_CODE,
  PS_TIMEOUT_MS,
  WINDOWS_PROCESS_TOOL,
  hostPsCommand,
  hostPsOptions,
  isWindowsHostPlatform,
  windowsBudgetMs,
  windowsProcessQueryArgs,
} from './host-process.ts';
import type { ReasonTable } from '@agent-device/kernel/errors';

/**
 * Why an identity read produced no evidence at all. A refused read is evidence about the host, not
 * about the pid: it never replaces the pid's own unknown facts, and never grants ownership.
 */
export const PROCESS_IDENTITY_READ_REASONS = {
  // The host refused to run the process-table tool; a sandbox around this process is the usual cause.
  denied: { reason: 'process-identity-read-denied' },
  // The pinned process-table tool is not installed on this host.
  toolMissing: { reason: 'process-identity-tool-missing' },
  // The read exceeded its budget before the host answered.
  timeout: { reason: 'process-identity-read-timeout' },
  // The read failed for any other reason; `errno` names it when the host gave one.
  failed: { reason: 'process-identity-read-failed' },
} as const satisfies ReasonTable<'process identity'>;

/** One {@link PROCESS_IDENTITY_READ_REASONS} spelling. */
export type ProcessIdentityReadUnavailableReason =
  (typeof PROCESS_IDENTITY_READ_REASONS)[keyof typeof PROCESS_IDENTITY_READ_REASONS]['reason'];

/** Why an identity read produced no evidence: the refusal, the tool it ran, and the errno when one came. */
export type ProcessIdentityReadUnavailable = Readonly<{
  reason: ProcessIdentityReadUnavailableReason;
  /** The pinned process-table tool the read tried to run. */
  tool: string;
  /** The errno the host answered with, present only when the host gave one. */
  errno?: string;
}>;

/**
 * Whether the host will answer identity reads at all. `available: true` says the process-table
 * tool ran, never that the pid exists; a read that never ran says why in `unavailable`.
 */
export type ProcessIdentityReadAvailability =
  | Readonly<{ available: true }>
  | Readonly<{ available: false; unavailable: ProcessIdentityReadUnavailable }>;

const DENIED_IDENTITY_READ = PROCESS_IDENTITY_READ_REASONS.denied.reason;
const TOOL_MISSING_IDENTITY_READ = PROCESS_IDENTITY_READ_REASONS.toolMissing.reason;

/**
 * Whether the unavailability is the host refusing the process-table read itself — denied, or the
 * tool not installed — rather than a read that ran and failed, or one that ran out of time. Only
 * a refusal explains why verification is impossible on this host; the others stay ordinary
 * unknown evidence.
 */
export function isProcessIdentityReadRefusal(
  unavailable: ProcessIdentityReadUnavailable,
): boolean {
  return (
    unavailable.reason === DENIED_IDENTITY_READ ||
    unavailable.reason === TOOL_MISSING_IDENTITY_READ
  );
}

/**
 * One-line rendering of the refused read for hints and diagnostics, e.g.
 * `process-identity-read-denied (EPERM from /bin/ps)`.
 */
export function describeProcessIdentityReadUnavailable(
  unavailable: ProcessIdentityReadUnavailable,
): string {
  const errno = unavailable.errno ? `${unavailable.errno} from ` : '';
  return `${unavailable.reason} (${errno}${unavailable.tool})`;
}

/**
 * Whether the host answers identity reads for `pid` right now. Called only to explain a read that
 * already returned no evidence: the process-table read either ran, which is `available` whether or
 * not it found the pid, or it never ran, which names why. This describes the read, never the pid:
 * it is not a verdict on ownership, liveness, or exit, and grants nothing.
 */
export async function readProcessIdentityReadAvailability(
  pid: number,
  options?: IdentityReadRequest,
): Promise<ProcessIdentityReadAvailability> {
  // A pid the reads would reject never reaches a tool, so no read can be refused for it.
  if (!Number.isInteger(pid) || pid <= 0) return { available: true };
  // What a host says about a pid is never a toolchain command to route elsewhere.
  return await withoutCommandExecutorOverride(() =>
    probeProcessIdentityReadAvailability(pid, options),
  );
}

async function probeProcessIdentityReadAvailability(
  pid: number,
  options?: IdentityReadRequest,
): Promise<ProcessIdentityReadAvailability> {
  const timeoutMs = typeof options === 'number' ? options : options?.timeoutMs;
  if (isWindowsHostPlatform()) {
    try {
      await runCmd(WINDOWS_PROCESS_TOOL, windowsProcessQueryArgs([pid]), {
        allowFailure: true,
        timeoutMs: windowsBudgetMs(timeoutMs),
      });
      return { available: true };
    } catch (error) {
      return {
        available: false,
        unavailable: classifyProcessIdentityReadFailure(error, WINDOWS_PROCESS_TOOL),
      };
    }
  }
  const tool = hostPsCommand();
  try {
    await runCmd(
      tool,
      ['-p', String(pid), '-o', 'pid=,state=,lstart='],
      hostPsOptions(timeoutMs ?? PS_TIMEOUT_MS),
    );
    return { available: true };
  } catch (error) {
    return { available: false, unavailable: classifyProcessIdentityReadFailure(error, tool) };
  }
}

/**
 * The typed reason a failed process-table read names, classified from the errno exec reported and
 * never its message: `EPERM`/`EACCES` is a refused read, `ENOENT` a missing tool, exec's own
 * deadline a timeout, and any other errno a failure the caller can quote.
 */
function classifyProcessIdentityReadFailure(
  error: unknown,
  tool: string,
): ProcessIdentityReadUnavailable {
  if (isCommandTimeoutError(error))
    return { reason: PROCESS_IDENTITY_READ_REASONS.timeout.reason, tool };
  const errno = readExecErrnoCode(error);
  if (errno === 'EPERM' || errno === 'EACCES')
    return { reason: DENIED_IDENTITY_READ, tool, errno };
  if (errno === 'ENOENT')
    return { reason: TOOL_MISSING_IDENTITY_READ, tool, errno };
  return {
    reason: PROCESS_IDENTITY_READ_REASONS.failed.reason,
    tool,
    ...(errno !== undefined ? { errno } : {}),
  };
}

/** Walks the cause chain exec leaves under its own error for the errno it reported, if any. */
function readExecErrnoCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && ERRNO_CODE.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}