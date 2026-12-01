import { AppError } from '@agent-device/kernel/errors';

/**
 * The timeout error {@link isCommandTimeoutError} classifies. A caller that kills a command at its
 * own `timeoutMs` reports the same fact `runCmd` does, whichever route the command took. A caller
 * that cannot attribute output to the killed command (a shared shell, say) leaves it empty.
 */
export function createCommandTimeoutError(
  executable: string,
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  exitCode = 1,
  stdout = '',
  stderr = '',
): AppError {
  // exec-guard-allow: deliberately no processExitError — "timed out after Nms"
  // beats whatever partial stderr the killed process left behind.
  return new AppError('COMMAND_FAILED', `${executable} timed out after ${timeoutMs}ms`, {
    cmd,
    args,
    stdout,
    stderr,
    exitCode,
    timeoutMs,
  });
}

/**
 * True only for the COMMAND_FAILED error raised at a command's own `timeoutMs`. Callers classify
 * with this rather than matching the message text, so a command whose own output says "timed out"
 * is not mistaken for one killed at its deadline.
 */
export function isCommandTimeoutError(error: unknown): error is AppError {
  return (
    error instanceof AppError &&
    error.code === 'COMMAND_FAILED' &&
    typeof error.details?.timeoutMs === 'number'
  );
}
