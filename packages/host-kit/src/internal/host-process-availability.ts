import { isCommandTimeoutError } from './exec.ts';
import {
  ERRNO_CODE,
  hostPsCommand,
  isWindowsHostPlatform,
  readPosixProcessFieldOutcome,
  readProcessCommand,
  readProcessStartTime,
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

/** The start-time read's answer, with the failure of that same read when it never ran. */
export type ProcessStartTimeEvidence = Readonly<{
  startTime: string | null;
  unavailable?: ProcessIdentityReadUnavailable;
}>;

/** The command read's answer, with the failure of that same read when it never ran. */
export type ProcessCommandEvidence = Readonly<{
  command: string | null;
  unavailable?: ProcessIdentityReadUnavailable;
}>;

const DENIED_IDENTITY_READ = PROCESS_IDENTITY_READ_REASONS.denied.reason;
const TOOL_MISSING_IDENTITY_READ = PROCESS_IDENTITY_READ_REASONS.toolMissing.reason;

/**
 * Whether the unavailability is the host refusing the process-table read itself — denied, or the
 * tool not installed — rather than a read that ran and failed, or one that ran out of time. Only
 * a refusal explains why verification is impossible on this host.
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
 * {@link readProcessStartTime} with the failure of that same read: the evidence a caller gets
 * after the read already answered nothing, without launching the tool again. It names the failure
 * of the read that ran, never a second probe's; Windows keeps its answer without an evidence
 * channel. The evidence describes the read, never the pid's ownership.
 */
export function readProcessStartTimeEvidence(pid: number): ProcessStartTimeEvidence {
  if (isWindowsHostPlatform()) return { startTime: readProcessStartTime(pid) };
  const { value, failure } = readPosixProcessFieldOutcome(pid, 'lstart=');
  return {
    startTime: value,
    ...(failure !== undefined
      ? { unavailable: classifyProcessIdentityReadFailure(failure, hostPsCommand()) }
      : {}),
  };
}

/**
 * {@link readProcessCommand} with the failure of that same read, keeping its order: a refused
 * start-check read ends the command read unread, exactly where the plain read returns nothing.
 */
export function readProcessCommandEvidence(
  pid: number,
  expectedStartTime?: string,
): ProcessCommandEvidence {
  if (isWindowsHostPlatform()) return { command: readProcessCommand(pid, expectedStartTime) };
  if (expectedStartTime !== undefined) {
    const start = readPosixProcessFieldOutcome(pid, 'lstart=');
    if (start.failure !== undefined)
      return {
        command: null,
        unavailable: classifyProcessIdentityReadFailure(start.failure, hostPsCommand()),
      };
    if (start.value !== expectedStartTime) return { command: null };
  }
  const command = readPosixProcessFieldOutcome(pid, 'command=');
  return {
    command: command.value,
    ...(command.failure !== undefined
      ? { unavailable: classifyProcessIdentityReadFailure(command.failure, hostPsCommand()) }
      : {}),
  };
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