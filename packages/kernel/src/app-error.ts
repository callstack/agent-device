import type { DiagnosticsRecordRef, DispatchDisclosure, KnownAppErrorCode } from './errors.ts';

// Intentionally widened with `(string & {})` so daemon-originated codes pass
// through verbatim without requiring the SDK union to be updated first. Known
// codes still autocomplete in IDEs. Tradeoff: `switch (err.code)` is no longer
// exhaustive by construction — SDK consumers handling unknown codes should
// include a default branch.
export type AppErrorCode = KnownAppErrorCode | (string & {});

/**
 * Details bag for AppError. Free-form context is allowed, but these keys carry
 * meaning at normalize/render time and must keep their types:
 * - `hint` — overrides `defaultHintForCode`; re-wraps preserve an existing hint.
 * - `diagnosticId` / `logPath` / `logPathUnavailable` / `diagnosticsRecord` —
 *   lifted onto the normalized error, stripped from details.
 * - `processExitError` + `stdout`/`stderr`/`exitCode` — marks a wrap of a real
 *   process exit so normalizeError can surface the first meaningful stderr line;
 *   build these via `execFailureDetails`/`requireExecSuccess` in @agent-device/host-kit/command
 *   rather than by hand.
 * - `retriable` — typed retry signal hoisted to the wire error shape.
 * - `reason` — machine-dispatchable sub-classification within a code.
 * - `encoderRefused` — whether an Android recorder's startup refusal names its encoder, which a
 *   smaller recording size can avoid.
 * - `dispatched` — {@link DispatchDisclosure} set by the producer that proved it; kept in details on
 *   the wire and never defaulted.
 */
export type AppErrorDetails = Record<string, unknown> & {
  hint?: string;
  diagnosticId?: string;
  logPath?: string;
  logPathUnavailable?: string;
  diagnosticsRecord?: DiagnosticsRecordRef;
  retriable?: boolean;
  /**
   * A string is the legacy summary that `normalizeError` lifts to the top level. A list names the
   * device groups that run a refused operation and stays in `details`.
   */
  supportedOn?: string | readonly string[];
  processExitError?: boolean;
  stdout?: string;
  stderr?: string;
  // null mirrors the raw child_process exit event: killed by signal, no code.
  exitCode?: number | null;
  reason?: string;
  encoderRefused?: boolean;
  dispatched?: DispatchDisclosure;
};

const APP_ERROR_BRAND = Symbol.for('agent-device.AppError');

export class AppError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== AppError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<symbol, unknown>)[APP_ERROR_BRAND] === true
    );
  }

  code: AppErrorCode;
  details?: AppErrorDetails;
  cause?: unknown;

  constructor(code: AppErrorCode, message: string, details?: AppErrorDetails, cause?: unknown) {
    super(message);
    Object.defineProperty(this, APP_ERROR_BRAND, { value: true });
    this.code = code;
    this.details = details;
    this.cause = cause;
  }
}
