import {
  AppError,
  normalizeError,
  retriableForErrorCode,
  toAppErrorCode,
  type DaemonError,
} from '@agent-device/kernel/errors';
import { normalizeTenantId } from '@agent-device/contracts/daemon-http';
import { resolveSessionRequestLog } from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  emitDiagnostic,
  flushDiagnosticsToSessionFile,
  getDiagnosticsMeta,
  updateDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionStore } from '../core/session-store.ts';
import { scopeRequestSession } from '../sessions/request-admission.ts';
import { resolveEffectiveSessionName } from '../sessions/session-routing.ts';
import { sessionIdleExpiredError } from './session-idle-expiry.ts';
import type { IdleSessionTombstone } from '../core/session-idle-tombstone.ts';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  claimRequestDiagnosticsRecord,
  requestDiagnosticsRecordId,
} from '../resources/artifact-tracking.ts';
import { tenantScopedSessionName } from '../core/session-tenant-scope.ts';
export function installDetachedRequestDiagnostics(
  req: DaemonRequest,
  store: Pick<SessionStore, 'resolveSessionDir'>,
): void {
  claimRequestDiagnosticsRecord(req);
  const tenant = normalizeTenantId(
    typeof req.meta?.tenantId === 'string' ? req.meta.tenantId : req.flags?.tenant,
  );
  const namespace = 'request-diagnostics';
  const session = tenant ? tenantScopedSessionName(tenant, namespace) : namespace;
  const record = resolveSessionRequestLog({
    session,
    sessionDir: store.resolveSessionDir(session),
    requestId: requestDiagnosticsRecordId(req),
    directory: 'request-records',
  });
  updateDiagnosticsScope({ logPath: record.path, logRecord: record.ref });
}

export function finalizeThrownRequestError(error: unknown): DaemonResponse {
  emitDiagnostic({
    level: 'error',
    phase: 'request_failed',
    data: { error: error instanceof Error ? error.message : String(error) },
  });
  const details = getDiagnosticsMeta();
  const record = flushDiagnosticsToSessionFile({ force: true });
  return {
    ok: false,
    error: normalizeError(error, {
      diagnosticId: details.diagnosticId,
      logPath: record?.path,
      diagnosticsRecord: record?.ref,
    }),
  };
}

export function finalizeDaemonResponse(response: DaemonResponse): DaemonResponse {
  const details = getDiagnosticsMeta();
  if (!response.ok) {
    emitDiagnostic({
      level: 'error',
      phase: 'request_failed',
      data: {
        code: response.error.code,
        message: response.error.message,
      },
    });
    const flushed = flushDiagnosticsToSessionFile({ force: true });
    // ADR 0012 decision 6, BLOCKER 2 (second follow-up): every handler-RETURNED
    // (as opposed to thrown) failure response is rebuilt here into a fresh
    // AppError before re-normalizing — this used to copy `hint`/`diagnosticId`/
    // `logPath` from the incoming `response.error` but NOT `retriable`/
    // `supportedOn`, so a handler that set them at the correct top-level
    // location (matching `DaemonError`'s wire contract) still lost them at
    // this reconstruction, regardless of how correctly the handler itself
    // built its response. Both are now carried through the same way, with the
    // same defensive `details` fallback `hint` already used (some cause
    // objects still carry them nested under `details` instead of top-level).
    const normalizedError = normalizeError(
      new AppError(toAppErrorCode(response.error.code), response.error.message, {
        ...(response.error.details ?? {}),
        hint:
          response.error.hint ??
          (typeof response.error.details?.hint === 'string'
            ? response.error.details.hint
            : undefined),
        diagnosticId: response.error.diagnosticId,
        logPath: response.error.logPath,
        diagnosticsRecord: response.error.diagnosticsRecord,
        retriable:
          response.error.retriable ??
          (typeof response.error.details?.retriable === 'boolean'
            ? response.error.details.retriable
            : undefined),
        supportedOn:
          response.error.supportedOn ??
          (typeof response.error.details?.supportedOn === 'string'
            ? response.error.details.supportedOn
            : undefined),
      }),
      {
        diagnosticId: details.diagnosticId,
        logPath: flushed?.path,
        diagnosticsRecord: flushed?.ref,
      },
    );
    return { ok: false, error: normalizedError };
  }
  emitDiagnostic({ level: 'info', phase: 'request_success' });
  flushDiagnosticsToSessionFile();
  return {
    ok: true,
    data: response.data,
  };
}

/**
 * ADR 0012 decision 6, R7 (C5a, BLOCKER 2): when a request finds no session
 * (SESSION_NOT_FOUND) but a live repair tombstone exists for its session key,
 * rewrite the error to an actionable recovery error. Any other error, or the
 * absence of a (non-expired) tombstone, passes through untouched.
 *
 * BLOCKER 2: a tombstone carrying `commitFailure` means the transaction
 * actually COMPLETED and a commit was attempted at teardown but FAILED (e.g.
 * no-clobber refusal, a filesystem error) — that is a materially different,
 * more specific situation than "reaped before it ever finished", so it gets
 * its own `REPAIR_COMMIT_FAILED` code carrying the real cause, rather than
 * being folded into the generic `REPAIR_SESSION_EXPIRED` expiry message.
 */
export function repairExpiredIfTombstoned(
  req: DaemonRequest,
  error: DaemonError,
  sessionStore: SessionStore,
): DaemonError {
  if (error.code !== 'SESSION_NOT_FOUND') return error;
  const address = resolveTombstoneSessionAddress(req, sessionStore);
  if (address === undefined) return error;
  const tombstone = sessionStore.readRepairTombstone(address);
  if (!tombstone) return error;
  const reRun = tombstone.sourcePath
    ? `re-run: replay ${tombstone.sourcePath} --save-script`
    : 're-run your replay <script> --save-script from the start';
  if (tombstone.commitFailure) {
    return normalizeError(
      new AppError(
        'REPAIR_COMMIT_FAILED',
        `The repair transaction for session "${req.session}" completed, but committing its healed script failed at teardown: ${tombstone.commitFailure.message}. ${reRun}.`,
      ),
    );
  }
  return normalizeError(
    new AppError(
      'REPAIR_SESSION_EXPIRED',
      `The --save-script repair session "${req.session}" was reaped before it was finalized (idle-reap); ${reRun}.`,
    ),
  );
}

/**
 * #2833: when a command finds no session because this daemon already expired it for idleness, the
 * answer stays `SESSION_NOT_FOUND` — the session genuinely is gone — but carries the typed reason,
 * the window it missed, and the device it released. A bare "Run open first" tells an agent on a
 * shared machine to retry an `open` that will collide with its own expired session's claim if the
 * release is still in flight, and gives it nothing to reason about either way.
 *
 * Consulted after the repair tombstone so an abandoned repair transaction keeps its own, more
 * specific recovery guidance. The address is resolved through the same routing the request took; a
 * name that cannot be resolved has no marker rather than an error that would replace the caller's.
 */
export function idleExpiredIfTombstoned(
  req: DaemonRequest,
  error: DaemonError,
  sessionStore: SessionStore,
): DaemonError {
  if (error.code !== 'SESSION_NOT_FOUND') return error;
  const tombstone = readIdleExpiryTombstoneSafely(req, sessionStore);
  if (!tombstone) return error;
  return normalizeError(sessionIdleExpiredError(tombstone.owner, tombstone));
}

function resolveTombstoneSessionAddress(
  req: DaemonRequest,
  sessionStore: SessionStore,
): string | undefined {
  try {
    return resolveEffectiveSessionName(scopeRequestSession(req), sessionStore, {
      attachesToSession: false,
    });
  } catch {
    return undefined;
  }
}

function readIdleExpiryTombstoneSafely(
  req: DaemonRequest,
  sessionStore: SessionStore,
): IdleSessionTombstone | undefined {
  const address = resolveTombstoneSessionAddress(req, sessionStore);
  if (address === undefined) return undefined;
  try {
    return sessionStore.readIdleExpiryTombstone(address);
  } catch {
    return undefined;
  }
}

// Phase 2 typed-error graft: add machine-readable signals to an error response.
// Returns the error unchanged unless a signal applies, so the default wire shape
// is preserved for the common codes.
export function enrichDaemonError(error: DaemonError): DaemonError {
  // A throw-site classification (lifted from details by normalizeError) wins
  // over the conservative code-level policy.
  const retriable = error.retriable ?? retriableForErrorCode(error.code);
  if (retriable === undefined) return error;
  return {
    ...error,
    retriable,
  };
}
