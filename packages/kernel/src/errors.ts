import { redactDiagnosticData, sanitizeErrorCause as normalizeErrorCause } from './redaction.ts';

/**
 * The known error codes as a value, so gates can enumerate them: every code
 * here must resolve a hint through `defaultHintForCode`, and every code
 * `retriableForErrorCode` classifies must have a recovery quiz in the help
 * benchmark (scripts/__tests__/help-conformance-error-recovery-coverage.test.ts).
 * `KnownAppErrorCode` is derived from this array, so a new code cannot be added
 * to the type without entering the enumeration.
 */
export const KNOWN_APP_ERROR_CODES = [
  'INVALID_ARGS',
  'DEVICE_NOT_FOUND',
  'DEVICE_IN_USE',
  'TOOL_MISSING',
  'APP_NOT_INSTALLED',
  'UNSUPPORTED_PLATFORM',
  'UNSUPPORTED_OPERATION',
  'NOT_IMPLEMENTED',
  'COMMAND_FAILED',
  'SESSION_NOT_FOUND',
  'UNAUTHORIZED',
  'ACCOUNT_ACTION_REQUIRED',
  'AMBIGUOUS_MATCH',
  'REPLAY_DIVERGENCE',
  'REPAIR_SESSION_EXPIRED',
  'REPAIR_COMMIT_FAILED',
  'UNKNOWN',
] as const;

export type KnownAppErrorCode = (typeof KNOWN_APP_ERROR_CODES)[number];

// Intentionally widened with `(string & {})` so daemon-originated codes pass
// through verbatim without requiring the SDK union to be updated first. Known
// codes still autocomplete in IDEs. Tradeoff: `switch (err.code)` is no longer
// exhaustive by construction — SDK consumers handling unknown codes should
// include a default branch.
export type AppErrorCode = KnownAppErrorCode | (string & {});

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

export function toAppErrorCode(
  code: string | undefined,
  fallback: AppErrorCode = 'COMMAND_FAILED',
): AppErrorCode {
  if (typeof code === 'string' && code.length > 0) return code;
  return fallback;
}

/**
 * Locator for one request's diagnostics record on the daemon host, in the
 * daemon's own vocabulary rather than as a filesystem path: `logPath` names
 * that same record as a path, which only a caller on the daemon host can read.
 * A remote caller fetches the record by this locator instead
 * (`GET /sessions/<session>/requests/<requestId>/diagnostics`).
 */
export type DiagnosticsRecordRef = {
  session: string;
  requestId: string;
};

/**
 * Whether the operation a failed request asked for reached the device. `no`: it provably never
 * did, so resending it is safe. `unknown`: it may have landed, so observe the device before
 * resending. A failure without the field was classified by no producer. The producer rows live in
 * `contracts/fixtures/dispatch-disclosure.json`.
 */
export type DispatchDisclosure = 'no' | 'unknown';

/** The error details bag as it crosses the wire: free-form, with the typed keys a reader may rely on. */
export type ErrorWireDetails = Record<string, unknown> & { dispatched?: DispatchDisclosure };

export type ErrorCause = {
  message: string;
  code?: string;
};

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
  dispatched?: DispatchDisclosure;
};

export type NormalizedError = {
  code: string;
  message: string;
  cause?: ErrorCause;
  hint?: string;
  diagnosticId?: string;
  /**
   * Diagnostics record path **the reader of this error can open**. A daemon
   * renders its own host path here; a client talking to a REMOTE daemon
   * replaces it with the caller-local copy it fetched, or drops it and sets
   * `logPathUnavailable` (see `localizeRemoteDaemonError`). A path the reader
   * cannot open never belongs in this field (#1801).
   */
  logPath?: string;
  /**
   * Why no readable `logPath` could be produced, e.g.
   * `remote daemon https://host, request 8f2c: 404`. Set only in place of
   * `logPath`, and never carries a daemon-host path.
   */
  logPathUnavailable?: string;
  /** Locator the record can be fetched by when it lives on a remote daemon. */
  diagnosticsRecord?: DiagnosticsRecordRef;
  /**
   * Lifted from `details.retriable` when a throw site classified the failure as
   * clearly transient (or clearly not). Included only when set, so the default
   * error wire shape is unchanged.
   */
  retriable?: boolean;
  supportedOn?: string;
  details?: ErrorWireDetails;
};

/**
 * The `matches`/`candidates` pair an `AMBIGUOUS_MATCH` producer puts on the
 * wire. The cap on `candidates` is owned by the one builder that fills this
 * shape (`elementMatchCandidateDetails` in capture-kit's line renderer), and
 * `readErrorCandidateViews` computes the "+N more" marker from
 * `matches - candidates.length`, so no consumer needs the constant itself.
 */
export type ElementMatchCandidateDetails = {
  candidates: string[];
  matches: number;
  refsGeneration?: number;
};

export type ErrorCandidateView =
  | (ElementMatchCandidateDetails & { kind: 'element-match' })
  | {
      kind: 'device';
      devices: Array<{ id: string; name: string; booted?: boolean }>;
    };

export function readErrorCandidateViews(
  details: Record<string, unknown> | undefined,
): ErrorCandidateView[] {
  const candidates = readStringArray(details?.candidates);
  const views: ErrorCandidateView[] = [];
  if (candidates.length > 0) {
    const matches = typeof details?.matches === 'number' ? details.matches : candidates.length;
    const refsGeneration =
      typeof details?.refsGeneration === 'number' ? details.refsGeneration : undefined;
    views.push({
      kind: 'element-match',
      candidates,
      matches,
      ...(refsGeneration !== undefined ? { refsGeneration } : {}),
    });
  }
  const devices = readDeviceList(details?.devices);
  if (devices.length > 0) views.push({ kind: 'device', devices });
  return views;
}

export function readElementMatchCandidateRefs(
  details: Record<string, unknown> | undefined,
): string[] {
  return readStringArray(details?.candidates).flatMap((candidate) => {
    const match = /^@(e\d+)(?:-s\d+)?(?:\s|$)/.exec(candidate);
    return match?.[1] ? [match[1]] : [];
  });
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function readDeviceList(value: unknown): Array<{ id: string; name: string; booted?: boolean }> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is { id: string; name: string; booted?: boolean } => {
    if (typeof entry !== 'object' || entry === null) return false;
    const record = entry as { id?: unknown; name?: unknown; booted?: unknown };
    return typeof record.id === 'string' && typeof record.name === 'string';
  });
}

/**
 * Error payload returned by the daemon transport. It is kept beside the local
 * error representation because clients immediately rehydrate this wire shape
 * into `AppError` before rendering or handling it.
 */
export type DaemonError = NormalizedError;

/** Rehydrate a daemon transport error into the error type used by local callers. */
export function throwDaemonError(error: DaemonError): never {
  throw new AppError(
    toAppErrorCode(error.code),
    error.message,
    {
      ...(error.details ?? {}),
      hint: error.hint,
      diagnosticId: error.diagnosticId,
      logPath: error.logPath,
      logPathUnavailable: error.logPathUnavailable,
      diagnosticsRecord: error.diagnosticsRecord,
      retriable: error.retriable,
      ...(error.supportedOn === undefined ? {} : { supportedOn: error.supportedOn }),
    },
    error.cause,
  );
}

/**
 * One published `error.details.reason` value. `reason` is the wire spelling and never changes once
 * published. `commands` names other CLI commands that also raise it, beyond the table owner. The
 * `//` line comment above the row is its one-sentence summary on the error reasons page; as a
 * comment it costs the shipped package nothing. A JSDoc block above it stays maintainer docs.
 */
export type ReasonRow = Readonly<{
  reason: string;
  commands?: readonly [string, ...string[]];
}>;

/**
 * A module's published reasons, owned by one CLI command or subsystem: `ReasonTable<'fold'>`,
 * `ReasonTable<'leases'>`. Declare a table `as const satisfies ReasonTable<Owner>` beside the code
 * that classifies those failures, and read `TABLE.member.reason` at each construction site, so an
 * undeclared reason does not compile. `pnpm generate:reasons` collects every table into the error
 * reasons page, under its owner. It refuses a reason value that two rows declare and a row command
 * the CLI does not have.
 */
export type ReasonTable<_Owner extends string> = Readonly<Record<string, ReasonRow>>;

/**
 * The `details.reason` values a pre-dispatch refusal answers with when the caller must know *why* a
 * request was stopped rather than read the prose: what a caller does to recover is the reason's
 * meaning, and the reason strings are wire vocabulary (documented in
 * `website/docs/docs/commands.md`). This map is the kernel-owned subset whose refusals always
 * state `dispatched: 'no'` too — a refusal that provably reached no device is exactly what makes a
 * retry safe. Other producers own their own reason strings beside their own disclosures.
 */
export const PRE_DISPATCH_REFUSAL_REASONS = {
  /**
   * A per-app setting was asked for while the request carries no app — the session binds none and,
   * for a setting that takes an app id, none was named for this request. Recovery: `open` the app
   * (or name the app id on the request), then retry. The daemon's `clear-app-state` pre-check and
   * the Apple, Android, and HarmonyOS owners all answer with this one reason for every per-app
   * setting, because the recovery is the same whichever setting asked.
   */
  // A per-app setting was requested, but the session binds no app and the request names none.
  sessionAppRequired: { reason: 'session_app_required' },
  /**
   * A device-bound command was asked for with neither an active session nor an explicit device
   * selector, so there was no target to route to. Recovery: `open` a session or pass `--platform`
   * or another device selector, then retry. One reason covers every command that asks the daemon to
   * find a device for it; the command it asks for stays in the message.
   */
  // The request has neither an active session nor a device selector.
  sessionOrDeviceSelectorRequired: { reason: 'session_or_device_selector_required' },
  /**
   * The caller named a session by hand and this daemon holds no session under that address, so the
   * command stopped before its device was chosen. Recovery: `open` that session again, or drop
   * `--session` and name a device selector to keep using the daemon sessionlessly. Unlike
   * `sessionOrDeviceSelectorRequired`, the caller *did* supply a target — a session address — and it
   * is that address which is gone, which is what a caller retries on after its daemon was replaced
   * or restarted mid-run (#3674).
   */
  // The request names a session that this daemon does not hold.
  namedSessionNotFound: { reason: 'named_session_not_found' },
  /**
   * An app-scoped setting named an app that resolves to no installed app on the target, so nothing
   * was granted, revoked, or cleared under that name. Recovery: run `apps` for the exact bundle id
   * or package, or install the app, then retry.
   */
  // The named app resolves to no installed app on the target.
  appNotInstalled: { reason: 'app_not_installed' },
  /**
   * The request envelope itself was malformed (for example a positional that is not a string), so
   * the transport refused it before any handler read it. Recovery: fix the client that built the
   * request; resending it unchanged fails the same way.
   */
  // The transport refused the request envelope before any handler read it.
  malformedRequest: { reason: 'malformed_request' },
} as const satisfies ReasonTable<'request admission'>;

/** Why a bounded composite (`batch`, a replay, or a `test` script) refuses one of its steps. */
export const BOUNDED_COMPOSITE_REASONS = {
  // The composite refused this step before dispatch because it must run as its own command, such as
  // a recording, trace, log, audio or perf capture. `details.shape` names the refused operation or
  // option, and `details.standaloneCommandName` the public command to run instead. Earlier steps
  // may have run.
  resourceUnsupported: {
    reason: 'bounded_composite_resource_unsupported',
    commands: ['replay', 'test'],
  },
} as const satisfies ReasonTable<'batch'>;

export type PreDispatchRefusalReason =
  (typeof PRE_DISPATCH_REFUSAL_REASONS)[keyof typeof PRE_DISPATCH_REFUSAL_REASONS]['reason'];

/** The details of a refusal that stopped a request before anything could reach a device. */
export type RefusalDetails<TReason extends PreDispatchRefusalReason> = AppErrorDetails & {
  reason: TReason;
  dispatched: 'no';
};

/** The details of a per-app setting refused for want of an app. */
export function sessionAppRequiredDetails(): RefusalDetails<
  (typeof PRE_DISPATCH_REFUSAL_REASONS)['sessionAppRequired']['reason']
> {
  return {
    reason: PRE_DISPATCH_REFUSAL_REASONS.sessionAppRequired.reason,
    dispatched: 'no',
  };
}

/**
 * The details of a request whose hand-named session this daemon does not hold. Every seam that
 * answers this event (the resolution guard in the daemon, `appstate`'s platform-aware refusal)
 * builds its details here, so one branch on `named_session_not_found` sees the same shape
 * wherever a lost session surfaces (#3674).
 */
export function namedSessionNotFoundDetails(
  session: string,
): RefusalDetails<(typeof PRE_DISPATCH_REFUSAL_REASONS)['namedSessionNotFound']['reason']> {
  return {
    reason: PRE_DISPATCH_REFUSAL_REASONS.namedSessionNotFound.reason,
    dispatched: 'no',
    session,
  };
}

/** The details of an app-scoped setting refused because its named app resolves to no installed app. */
export function appNotInstalledDetails(): RefusalDetails<
  (typeof PRE_DISPATCH_REFUSAL_REASONS)['appNotInstalled']['reason']
> {
  return {
    reason: PRE_DISPATCH_REFUSAL_REASONS.appNotInstalled.reason,
    dispatched: 'no',
  };
}

/** The details of a request envelope the transport refused before any handler read it. */
export function malformedRequestDetails(): RefusalDetails<
  (typeof PRE_DISPATCH_REFUSAL_REASONS)['malformedRequest']['reason']
> {
  return {
    reason: PRE_DISPATCH_REFUSAL_REASONS.malformedRequest.reason,
    dispatched: 'no',
  };
}

/** The details of a command refused for want of a target to route to. */
export function sessionOrDeviceSelectorRequiredDetails(): RefusalDetails<
  (typeof PRE_DISPATCH_REFUSAL_REASONS)['sessionOrDeviceSelectorRequired']['reason']
> {
  return {
    reason: PRE_DISPATCH_REFUSAL_REASONS.sessionOrDeviceSelectorRequired.reason,
    dispatched: 'no',
  };
}

/**
 * `details.reason` of a request its requester abandoned. One row, so every layer that must let a
 * cancellation through untouched (retry loops, provider adapters, runner transports) dispatches on
 * the same typed reason through {@link isRequestCanceledDetails}.
 */
export const REQUEST_CANCELED_REASONS = {
  // The caller canceled the request or disconnected before the work finished, so the command
  // stopped waiting, including on a snapshot, native build, provider request, device start or
  // install. A provider device start already submitted may keep running. No retry is needed unless
  // the cancellation was unintended.
  canceled: { reason: 'request_canceled' },
} as const satisfies ReasonTable<'request cancellation'>;
const REQUEST_CANCELED_MESSAGE = 'request canceled';
/**
 * A platform runtime that broke its own contract: a contract bug, never a legitimate refusal.
 * Declared here, beside the typed error factories, so the gateway, the binders and the durable
 * capture readers that raise it already have it in their closure.
 */
export const RUNTIME_CONTRACT_REASONS = {
  // A platform runtime broke its own contract: an owner advertised an operation it cannot perform,
  // runtime registrations conflict, are missing or do not match the selected device, or a capture
  // runtime returned a durable record for another session or device. Report the device and command.
  invalid: { reason: 'runtime-contract-invalid' },
} as const satisfies ReasonTable<'platform runtime'>;

/**
 * A runtime owner whose facts advertised an operation it cannot actually perform. Built here so
 * every binder that reaches it already has it in its closure; `contracts/runtime-contract-error` is
 * its public subpath for platform packages.
 */
export function createRuntimeContractInvalidError(message: string): AppError {
  return new AppError('COMMAND_FAILED', message, {
    reason: RUNTIME_CONTRACT_REASONS.invalid.reason,
    hint: 'This is an agent-device runtime contract bug; report the selected device and command.',
  });
}

/**
 * The provider fail-closed refusal every interactor binder answers with when the selected provider
 * no longer exposes its interactor. Facts advertised the operation, so this names an ownership
 * bug, and each binder pairs it with its own message. Declared beside the error factories because
 * the binders in contracts raise it from modules that must not grow their eager closure.
 */
export const INTERACTOR_BINDING_REFUSAL_REASONS = {
  // The selected provider owns this operation but exposes no bound interactor for it.
  providerInteractorMissing: { reason: 'provider-runtime-interactor-missing' },
} as const satisfies ReasonTable<'interactor binding'>;

/**
 * Why `keyboard dismiss` leaves a visible keyboard up. The Apple runner's `RUNNER_ERROR_CODES` row
 * writes the same spelling as a literal, which the runner refusal docs guard reads. Declared here
 * because `contracts/keyboard` would grow the Android input-state reader's eager closure.
 */
export const KEYBOARD_DISMISS_REASONS = {
  // The keyboard stayed up: the Apple runner leaves a visible keyboard alone and presses nothing, or
  // the Android IME stayed visible after one Escape key event, which may have reached the app.
  // `details.dispatched` says which.
  unavailable: { reason: 'keyboard_dismiss_unavailable' },
} as const satisfies ReasonTable<'keyboard'>;

/**
 * Why a durable capture (a screen recording, app log, audio probe or perf capture) could not be
 * cleaned up or reattached. Runtimes return these as the `reason` of a `cleanup-pending` or
 * `unreattachable` outcome (`contracts/durable-resource`), and the capture mechanics publish that
 * outcome's reason unchanged. Declared here because the runtime gateway and the capture admission
 * ledgers also raise them, and kernel errors is the one module all of them already load.
 */
export const DURABLE_RESOURCE_REASONS = {
  // The capture's durable record now belongs to another owner, or its descriptor or evidence no
  // longer matches the owning session or device, so nothing was signaled or removed. It is not
  // retried.
  ownershipFenceLost: { reason: 'ownership-fence-lost' },
  // The runtime owner the request needs is not available: the platform runtime gateway has no
  // runtime for the selected owner, or the transport that owns a capture could not be reached to
  // clean it up.
  ownerUnavailable: { reason: 'owner-unavailable' },
  // The device transport failed while a capture was being stopped, collected or cleaned up.
  transportFailed: { reason: 'transport-failed' },
  // A capture's cleanup failed or could not be confirmed, so its record is kept for a later retry,
  // and a new capture on that device is refused until the earlier one is confirmed gone.
  cleanupUnconfirmed: { reason: 'cleanup-unconfirmed' },
  // The capture's descriptor or recorded state cannot be read well enough to clean it up
  // automatically; its record is kept for manual recovery.
  manualRecoveryRequired: { reason: 'manual-recovery-required' },
  // The capture's stored descriptor is malformed, or names a device, backend or session paths
  // other than its owner's, so the capture cannot be reattached.
  descriptorInvalid: { reason: 'descriptor-invalid' },
  // The capture's stored descriptor was written in a different descriptor version than this build
  // reads, so it cannot be reattached; its record is kept.
  descriptorVersionUnsupported: { reason: 'descriptor-version-unsupported' },
  // The capture's process or transport cannot be reattached after the daemon restarted, so only
  // its cleanup can run.
  transportNotReattachable: { reason: 'transport-not-reattachable' },
} as const satisfies ReasonTable<'durable captures'>;

const REQUEST_CANCELED_HINT =
  'The request was canceled intentionally (explicit cancel or client disconnect) — no retry is needed unless the cancellation was unintended.';

/**
 * The canceled-request error. `details` may add evidence (what was released,
 * which command was interrupted) or override the hint; the reason itself is
 * not overridable, so a caller cannot build one this predicate misses.
 */
export function createRequestCanceledError(details?: AppErrorDetails, cause?: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    REQUEST_CANCELED_MESSAGE,
    { hint: REQUEST_CANCELED_HINT, ...details, reason: REQUEST_CANCELED_REASONS.canceled.reason },
    cause,
  );
}

/** The two deadlines that end work with a reason naming which budget ran out. */
export const TIMEOUT_REASONS = {
  // The daemon request's deadline left no time to finish its work.
  daemonDeadline: { reason: 'daemon_request_timeout' },
  // An `AbortSignal.timeout` ended the wait before the operation it guarded finished.
  operationDeadline: { reason: 'operation_deadline_expired' },
} as const satisfies ReasonTable<'timeouts'>;

/** Whether `details` carry {@link TIMEOUT_REASONS.daemonDeadline}, for a caller holding details. */
export function isRequestDeadlineDetails(details: AppErrorDetails | undefined): boolean {
  return details?.reason === TIMEOUT_REASONS.daemonDeadline.reason;
}

/**
 * The error of a request whose deadline passed before its work could finish. `details` may add
 * evidence (`timeoutMs`, `requestId`, a cause reason) or override the hint; the reason is fixed.
 */
export function createRequestDeadlineError(details?: AppErrorDetails, cause?: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Daemon request deadline exceeded',
    {
      hint: 'Check completed steps and the current device state before retrying the timed-out operation.',
      ...details,
      reason: TIMEOUT_REASONS.daemonDeadline.reason,
    },
    cause,
  );
}

/**
 * The typed reason of a canceled request, for a caller holding the details rather than the error:
 * a rule table that matches on details needs the same fact {@link isRequestCanceledError} reads, and
 * must not restate the literal.
 */
export function isRequestCanceledDetails(details: AppErrorDetails | undefined): boolean {
  return details?.reason === REQUEST_CANCELED_REASONS.canceled.reason;
}

export function isRequestCanceledError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.code !== 'COMMAND_FAILED') return false;
  if (isRequestCanceledDetails(error.details)) return true;
  // Owned debt: canceled errors that crossed a wire without their details keep
  // the message; do not add new message sniffs beside it.
  return error.message === REQUEST_CANCELED_MESSAGE;
}

/** The message of whatever was thrown, for diagnostics that must not themselves throw. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What a process answered, which is what an exec failure has to report: the two streams and how the
 * process exited. `exitCode` is null for a process ended by a signal, mirroring `child_process`.
 */
export type CommandFailureAnswer = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
}>;

/**
 * Details for a command that ran and exited badly, so `normalizeError` can surface the stderr
 * excerpt. Build every wrap of a real process exit from here (or from `requireCommandSuccess`)
 * rather than by spreading the trio, which is how a wrap ends up reporting only an exit code.
 *
 * `@agent-device/host-kit/command`'s `execFailureDetails` and `requireExecSuccess` add the host's own
 * toolchain reading on top of these details. A caller that holds only a command result and no host —
 * a platform plugin whose commands answer through its `PlatformHost` — uses this, since the trio and
 * its flag belong to the error, not to the module that ran the process.
 */
export function commandFailureDetails(
  answer: CommandFailureAnswer,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    stdout: answer.stdout,
    stderr: answer.stderr,
    exitCode: answer.exitCode,
    processExitError: true,
    ...extra,
  };
}

/**
 * Raises `COMMAND_FAILED` for a non-zero answer, keeping the streams for `normalizeError`, and
 * passes a zero answer through unchanged. A functional `extra` is evaluated only on failure.
 */
export function requireCommandSuccess<R extends CommandFailureAnswer>(
  answer: R,
  message: string,
  extra?: Record<string, unknown> | ((answer: R) => Record<string, unknown>),
): R {
  if (answer.exitCode === 0) return answer;
  throw new AppError(
    'COMMAND_FAILED',
    message,
    commandFailureDetails(answer, typeof extra === 'function' ? extra(answer) : extra),
  );
}

/** One command a retry loop ran and could not make succeed, kept in the tool's own terms. */
export type CommandAttemptFailure = {
  args: readonly string[];
  stdout: string;
  stderr: string;
  exitCode: number;
};

/**
 * The per-attempt view a retry loop attaches to its refusal, so the caller can tell which spelling
 * the device rejected rather than only that all of them failed. Stderr is truncated per attempt, not
 * in total: every attempt keeps a head of its own, because the loop usually fails for a reason that
 * appears in only one of them.
 */
const COMMAND_ATTEMPT_STDERR_BUDGET = 400;

export function summarizeCommandAttemptFailures(
  failures: CommandAttemptFailure[],
): Array<{ args: string; exitCode: number; stderr: string }> {
  return failures.map((failure) => ({
    args: failure.args.join(' '),
    exitCode: failure.exitCode,
    stderr: failure.stderr.slice(0, COMMAND_ATTEMPT_STDERR_BUDGET),
  }));
}

export function asAppError(err: unknown, fallbackCode: AppErrorCode = 'UNKNOWN'): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    return new AppError(fallbackCode, err.message, undefined, err);
  }
  return new AppError(fallbackCode, 'Unknown error', { err });
}

export function isAgentDeviceError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export type NormalizeErrorContext = {
  diagnosticId?: string;
  logPath?: string;
  diagnosticsRecord?: DiagnosticsRecordRef;
};

export function normalizeAgentDeviceError(
  err: unknown,
  context: NormalizeErrorContext = {},
): NormalizedError {
  return normalizeError(err, context);
}

export function normalizeError(err: unknown, context: NormalizeErrorContext = {}): NormalizedError {
  const appErr = asAppError(err);
  const details = appErr.details ? redactDiagnosticData(appErr.details) : undefined;
  const diagnosticId = stringDetail(details, 'diagnosticId') ?? context.diagnosticId;
  const logPath = stringDetail(details, 'logPath') ?? context.logPath;
  const logPathUnavailable = stringDetail(details, 'logPathUnavailable');
  const diagnosticsRecord =
    readDiagnosticsRecordRef(details?.diagnosticsRecord) ?? context.diagnosticsRecord;
  const hint = stringDetail(details, 'hint') ?? defaultHintForCode(appErr.code);
  const retriable = booleanDetail(details, 'retriable') ?? retriableForErrorCode(appErr.code);
  const supportedOn = stringDetail(details, 'supportedOn');
  const cleanDetails = stripDiagnosticMeta(details);
  const message = maybeEnrichCommandFailedMessage(appErr.code, appErr.message, details);
  const cause = normalizeErrorCause(appErr.cause);

  return {
    code: appErr.code,
    message,
    ...(cause !== undefined ? { cause } : {}),
    hint,
    diagnosticId,
    logPath,
    ...(logPathUnavailable !== undefined ? { logPathUnavailable } : {}),
    ...(diagnosticsRecord !== undefined ? { diagnosticsRecord } : {}),
    // Typed-error signals stay absent unless confidently known (#939 wire shape).
    ...(retriable !== undefined ? { retriable } : {}),
    ...(supportedOn !== undefined ? { supportedOn } : {}),
    details: cleanDetails,
  };
}

const GENERIC_EXIT_MESSAGE = /^\S+ exited with code -?\d+$/;

function maybeEnrichCommandFailedMessage(
  code: string,
  message: string,
  details: Record<string, unknown> | undefined,
): string {
  if (code !== 'COMMAND_FAILED') return message;
  if (details?.processExitError !== true) return message;
  const stderr = typeof details?.stderr === 'string' ? details.stderr : '';
  const excerpt = firstStderrLine(stderr);
  if (!excerpt) return message;
  // Generic "<tool> exited with code N" wraps carry no context of their own,
  // so the stderr excerpt replaces them outright. Curated wrap messages keep
  // the specific failure description and gain the excerpt as a suffix.
  if (GENERIC_EXIT_MESSAGE.test(message)) return excerpt;
  if (message.includes(excerpt)) return message;
  return `${message}: ${excerpt}`;
}

// Boilerplate preamble lines and tool-name/severity prefixes carry nothing the
// code/message don't already convey. These lists live in the kernel deliberately:
// normalizeError renders wire-level errors after platform code has run, so
// platforms cannot contribute patterns — revisit as a registry only if the
// lists outgrow a handful of entries.
const STDERR_SKIP_PATTERNS = [
  /^an error was encountered processing the command/i,
  /^underlying error\b/i,
  /^simulator device failed to complete the requested operation/i,
];
const STDERR_NOISE_PREFIX = /^(?:(?:adb|xcrun|simctl):\s*)?(?:error:\s*)?/i;

function firstStderrLine(stderr: string): string | null {
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (STDERR_SKIP_PATTERNS.some((pattern) => pattern.test(line))) continue;
    const excerpt = line.replace(STDERR_NOISE_PREFIX, '').trim();
    if (!excerpt) continue;
    return excerpt.length > 200 ? `${excerpt.slice(0, 200)}...` : excerpt;
  }
  return null;
}

function stringDetail(
  details: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = details?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** The recorded {@link DispatchDisclosure} in a details bag, or `undefined` when no layer recorded one. */
export function readDispatchDisclosure(
  details: Record<string, unknown> | undefined,
): DispatchDisclosure | undefined {
  const value = details?.dispatched;
  return value === 'no' || value === 'unknown' ? value : undefined;
}

/**
 * Narrows an untrusted `diagnosticsRecord` — off the wire or out of a details
 * bag — to the locator type, or `undefined`. One reader, so a daemon payload
 * and a details bag can never be accepted on different terms.
 */
export function readDiagnosticsRecordRef(value: unknown): DiagnosticsRecordRef | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { session, requestId } = value as Partial<DiagnosticsRecordRef>;
  if (typeof session !== 'string' || typeof requestId !== 'string') return undefined;
  if (session.length === 0 || requestId.length === 0) return undefined;
  return { session, requestId };
}

function booleanDetail(
  details: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = details?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Facts a publisher leaves for a later catch in the same process, never for a caller: whether a rule
 * row named this failure, and whether the host's own deadline ended the command behind it. Both
 * describe our machinery rather than the caller's problem, and the caller was already handed the
 * verdict those facts produced as `reason` and `hint` (#2690 review).
 */
const INTERNAL_PLUMBING_DETAIL_KEYS = ['startupRuleMatched', 'startupHostDeadlineHit'] as const;

function stripDiagnosticMeta(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const output = { ...details };
  for (const key of INTERNAL_PLUMBING_DETAIL_KEYS) delete output[key];
  delete output.hint;
  delete output.diagnosticId;
  delete output.logPath;
  delete output.logPathUnavailable;
  delete output.diagnosticsRecord;
  delete output.retriable;
  if (typeof output.supportedOn === 'string') delete output.supportedOn;
  return Object.keys(output).length > 0 ? output : undefined;
}

/**
 * Conservative retriability policy for the Phase 2 typed-error graft. A code is
 * listed only when the verdict is clear (a retry can succeed without the caller
 * changing anything, or it definitely cannot); unlisted codes stay `undefined`
 * so the error wire shape is unchanged unless we have a confident answer.
 *
 * Keyed by `KnownAppErrorCode`, so a verdict cannot be given to a code the
 * registry does not enumerate — that would classify a code as retriable while
 * escaping the gate that requires a recovery quiz for it.
 */
const RETRIABILITY_BY_CODE: Partial<Record<KnownAppErrorCode, boolean>> = {
  // The device is healthy but currently leased/busy — the same request can
  // succeed once it frees up.
  DEVICE_IN_USE: true,
};

function isKnownAppErrorCode(code: string): code is KnownAppErrorCode {
  return (KNOWN_APP_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * The retriability verdict for a code, or `undefined` when there is none —
 * including for every daemon/runner-originated code outside
 * `KNOWN_APP_ERROR_CODES`, which cannot carry a verdict at all.
 */
export function retriableForErrorCode(code: string): boolean | undefined {
  return isKnownAppErrorCode(code) ? RETRIABILITY_BY_CODE[code] : undefined;
}

/**
 * The recovery step for a failure whose producer gave no hint. The CLI prints it as the `Next:`
 * step, so it never asks for a `--debug` rerun (a failure already flushed its diagnostics log) or
 * for a blind retry. It depends on the code only: the CLI adds the observe-first step from the
 * final `details.dispatched` when it prints the line, so a layer that raises the disclosure after
 * this hint was resolved cannot leave a stale retry instruction behind.
 */
export function defaultHintForCode(code: string): string {
  return codeRecoveryHint(code) ?? 'Read the diagnostics log for the failing step.';
}

function codeRecoveryHint(code: string): string | undefined {
  switch (code) {
    case 'INVALID_ARGS':
      return 'Fix the command arguments; run help <command> for usage.';
    case 'SESSION_NOT_FOUND':
      return 'Run open <app> first, or pass an explicit device selector.';
    case 'TOOL_MISSING':
      return 'Install the missing tool and put it on PATH.';
    case 'DEVICE_NOT_FOUND':
      return 'Run devices to list available targets, then pass a selector that matches one.';
    case 'APP_NOT_INSTALLED':
      return 'Run apps to discover the exact installed package or bundle id, or install the app before open.';
    case 'UNSUPPORTED_OPERATION':
      return 'This command is not available for the selected platform/device.';
    case 'UNSUPPORTED_PLATFORM':
      return 'This platform is not supported for the requested operation; run devices to inspect available targets.';
    case 'AMBIGUOUS_MATCH':
      return 'Multiple candidates matched. Narrow the query or pass an exact identifier.';
    case 'DEVICE_IN_USE':
      return 'The device is busy with another agent-device request; retry once it frees up.';
    case 'REPLAY_DIVERGENCE':
      return 'Repair the step from the divergence report: its screen and selector suggestions.';
    case 'REPAIR_SESSION_EXPIRED':
      return 'The --save-script repair session was reaped before it was finalized; re-run replay <script> --save-script from the start.';
    case 'REPAIR_COMMIT_FAILED':
      return 'The repair transaction completed, but committing its healed script failed at teardown (no-clobber refusal or a filesystem error); inspect the target path/permissions, then re-run replay <script> --save-script to retry.';
    case 'NOT_IMPLEMENTED':
      return 'This command is part of the planned API but is not implemented yet.';
    case 'UNAUTHORIZED':
      return 'Refresh daemon metadata and retry the command.';
    case 'ACCOUNT_ACTION_REQUIRED':
      return 'Finish the step the cloud account needs, then run the command again.';
    case 'UNKNOWN':
      return 'Unexpected internal error. Read the diagnostics log, and report it if the error persists.';
    default:
      return undefined;
  }
}

export type DispatchDisclosureEvidence = {
  /** Steps of a multi-step operation that reached the device before it failed. */
  dispatchedSteps?: number;
};

/**
 * Records, on the failure it proved, what a producer knows about whether the requested operation
 * reached the device. A producer owns its verdict, so this overwrites; a later layer that only
 * infers the verdict from its own side-effect seam uses {@link discloseUnclassifiedDispatch}.
 */
export function discloseDispatch<Failure extends AppError>(
  error: Failure,
  dispatched: DispatchDisclosure,
  evidence: DispatchDisclosureEvidence = {},
): Failure {
  error.details = { ...error.details, ...evidence, dispatched };
  return error;
}

/**
 * The details of a failure after `dispatchedSteps` device-reaching steps of its operation returned.
 * `no` describes the whole requested operation, so it holds only while no step was dispatched; after
 * that the failure is `unknown`, and `details.dispatchedSteps` adds this count to any count the
 * failing step already carries.
 */
export function detailsAfterDispatchedSteps(
  details: ErrorWireDetails | undefined,
  dispatchedSteps: number,
): ErrorWireDetails | undefined {
  if (dispatchedSteps === 0) return details;
  const innerSteps = details?.dispatchedSteps;
  return {
    ...details,
    dispatchedSteps: dispatchedSteps + (typeof innerSteps === 'number' ? innerSteps : 0),
    dispatched: 'unknown',
  };
}

/**
 * {@link detailsAfterDispatchedSteps} on a thrown failure. A failure that is not an
 * {@link AppError} passes through unchanged for the boundary that normalizes it.
 */
export function discloseDispatchAfterSteps(error: unknown, dispatchedSteps: number): unknown {
  if (!(error instanceof AppError)) return error;
  error.details = detailsAfterDispatchedSteps(error.details, dispatchedSteps);
  return error;
}

/** The side-effect seam's verdict, recorded only when no producer classified the failure. */
export function discloseUnclassifiedDispatch<Failure extends AppError>(
  error: Failure,
  dispatched: DispatchDisclosure,
): Failure {
  if (error.details?.dispatched !== undefined) return error;
  return discloseDispatch(error, dispatched);
}

export const PROVIDER_CREDENTIAL_REASONS = {
  // The host lacks the credential the provider requires to authenticate the request.
  missing: { reason: 'missing_provider_credentials' },
} as const satisfies ReasonTable<'provider credentials'>;

/** Reasons a cloud-booked session that an installed plugin drives answers with. */
export const CLOUD_ATTACHMENT_REASONS = {
  // The installed plugin package that the cloud session names is missing, inactive, or incompatible.
  pluginRequired: { reason: 'cloud_plugin_required', commands: ['connect'] },
  // The scoped session credential expired or its issuer rejected it; connect again to renew it.
  tokenRejected: { reason: 'cloud_attachment_token_rejected', commands: ['connect'] },
  // The cloud session ended or its deadline passed; disconnect to clear it.
  sessionEnded: { reason: 'cloud_session_ended', commands: ['connect', 'disconnect', 'install'] },
} as const satisfies ReasonTable<'cloud sessions'>;

/**
 * The refusal for a cloud session whose plugin package is missing, inactive, or incompatible.
 * `booked` says whether a session exists that disconnect can end. `installCommand` is the exact
 * command that installs the release matching this CLI.
 */
export function cloudPluginRequiredError(
  plugin: string,
  booked: boolean,
  installCommand = `agent-device plugins add ${plugin}`,
): AppError {
  return new AppError('COMMAND_FAILED', `The plugin ${plugin} is required for this session.`, {
    reason: CLOUD_ATTACHMENT_REASONS.pluginRequired.reason,
    package: plugin,
    hint:
      `Install or update it with ${installCommand}, or from its packed tarball, then retry.` +
      (booked ? ' Run agent-device disconnect to end the session instead.' : ''),
  });
}

export const PLUGIN_INSTALLATION_REASONS = {
  // A command requires a plugin that is absent.
  notInstalled: { reason: 'plugin-not-installed', commands: ['connect', 'replay', 'test'] },
  // The selected plugin cannot supply the requested provider.
  unavailable: { reason: 'plugin-unavailable', commands: ['connect'] },
  // The provider offers builds and no devices. Use it with agent-device build --builder.
  buildsOnly: { reason: 'provider-builds-only', commands: ['connect'] },
} as const satisfies ReasonTable<'plugins'>;
