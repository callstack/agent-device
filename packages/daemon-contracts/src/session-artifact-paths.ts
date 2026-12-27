import fs from 'node:fs';
import path from 'node:path';
import type { DiagnosticsRecordRef } from '@agent-device/kernel/errors';
import { AppError } from '@agent-device/kernel/errors';
import {
  isCanonicalSessionSegment,
  isSafeSessionSegment,
  safeSessionName,
} from '@agent-device/host-kit/session-paths';
import type { AppLogSessionArtifacts } from '@agent-device/contracts/app-log-runtime';

/** Path to session-scoped platform subprocess output, such as Apple runner xcodebuild logs. */
export function resolveSessionRunnerLogPath(sessionDir: string): string {
  return path.join(sessionDir, 'runner.log');
}

/** Root for daemon-owned replay test invocations in one session. */
export function resolveSessionTestArtifactsRoot(sessionDir: string): string {
  return path.join(sessionDir, 'test-artifacts');
}

/** Path to request-scoped daemon diagnostics for this session. */
export function resolveSessionRequestLogPath(
  sessionDir: string,
  requestId: string | undefined,
  directory: 'requests' | 'request-records' | 'requests-unleased' = 'requests',
): string {
  const safeRequestId = safeSessionName(requestId && requestId.length > 0 ? requestId : 'unknown');
  return path.join(sessionDir, directory, `${safeRequestId}.ndjson`);
}

/**
 * The request diagnostics record for one request: the path it is written to on
 * this host, and the locator a remote caller fetches the same record by
 * (#1801). Built in one call so the two can never name different records.
 */
export function resolveSessionRequestLog(params: {
  sessionDir: string;
  session: string;
  requestId: string | undefined;
  directory?: 'request-records';
}): { path: string; ref: DiagnosticsRecordRef } {
  return {
    path: resolveSessionRequestLogPath(params.sessionDir, params.requestId, params.directory),
    ref: {
      session: params.session,
      requestId: params.requestId && params.requestId.length > 0 ? params.requestId : 'unknown',
    },
  };
}

/**
 * Where a CLIENT keeps its own copy of a remote daemon's request diagnostics
 * record (#1801). Mirrors the daemon-side layout under the caller's state dir
 * so a CI job can archive `remote-diagnostics/` wholesale.
 */
export function resolveRemoteRequestDiagnosticsPath(
  stateDir: string,
  ref: DiagnosticsRecordRef,
): string {
  return resolveSessionRequestLogPath(
    resolveSessionDir(path.join(stateDir, 'remote-diagnostics'), ref.session),
    ref.requestId,
  );
}

/**
 * The one place a session name becomes a directory, so the invariant that every
 * session dir lies beneath `sessionsDir` is enforced here rather than by each
 * caller: `.` and `..` survive `safeSessionName` and would resolve to the
 * sessions dir itself or the daemon state dir above it.
 */
export function resolveSessionDir(sessionsDir: string, sessionName: string): string {
  if (!isSafeSessionSegment(sessionName)) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid session name ${JSON.stringify(sessionName)}: a session name cannot be empty, ".", or "..".`,
    );
  }
  return path.join(sessionsDir, safeSessionName(sessionName));
}

function resolveSessionAppLogPath(sessionsDir: string, address: string): string {
  return path.join(resolveSessionDir(sessionsDir, address), 'app.log');
}

function resolveSessionAppLogPidPath(sessionsDir: string, address: string): string {
  return path.join(resolveSessionDir(sessionsDir, address), 'app-log.pid');
}

/**
 * Per-session-lifetime directory under `sessionsDir` for app-log artifacts. Uses a 2-level path
 * (`lifetimes/<lifetimeId>`) that no sanitized session name can produce, so reopened sessions and
 * colliding sanitized addresses never share retained app logs.
 */
export function resolveLifetimeAppLogDir(sessionsDir: string, lifetimeId: string): string {
  if (!isCanonicalSessionSegment(lifetimeId)) {
    throw new AppError('INVALID_ARGS', 'An app-log lifetime id must name one directory.');
  }
  return path.join(resolveLifetimeAppLogRoot(sessionsDir), lifetimeId);
}

/** The directory that holds every lifetime's app-log directory. */
export function resolveLifetimeAppLogRoot(sessionsDir: string): string {
  return path.join(sessionsDir, 'lifetimes');
}

export function resolveLifetimeAppLogPath(sessionsDir: string, lifetimeId: string): string {
  return path.join(resolveLifetimeAppLogDir(sessionsDir, lifetimeId), 'app.log');
}

export function resolveLifetimeAppLogPidPath(sessionsDir: string, lifetimeId: string): string {
  return path.join(resolveLifetimeAppLogDir(sessionsDir, lifetimeId), 'app-log.pid');
}

/**
 * The one derivation of a session's app-log artifacts, shared by the live store, daemon startup
 * recovery and owner-scoped claim recovery. It reads only data a durable app-log record holds, so
 * recovery after a crash derives the same paths the live session wrote. `lifetimeId` is undefined
 * only for a record written before app logs were scoped to a session lifetime.
 */
export function resolveAppLogSessionArtifacts(
  sessionsDir: string,
  sessionId: string,
  lifetimeId: string | undefined,
): AppLogSessionArtifacts {
  return lifetimeId === undefined
    ? {
        outputPath: resolveSessionAppLogPath(sessionsDir, sessionId),
        pidPath: resolveSessionAppLogPidPath(sessionsDir, sessionId),
      }
    : {
        outputPath: resolveLifetimeAppLogPath(sessionsDir, lifetimeId),
        pidPath: resolveLifetimeAppLogPidPath(sessionsDir, lifetimeId),
      };
}

type ManagedSessionArtifactPath = Readonly<{
  sessionsDir: string;
  pathname: string;
  basename: string;
  label: string;
}>;

export function requireManagedSessionArtifactPath(input: ManagedSessionArtifactPath): string {
  const root = path.resolve(input.sessionsDir);
  const resolved = path.resolve(input.pathname);
  if (path.basename(resolved) !== input.basename) {
    throw new Error(`${input.label} is outside the daemon-owned sessions directory`);
  }
  if (fs.existsSync(root) && fs.existsSync(path.dirname(resolved))) {
    const realRoot = fs.realpathSync.native(root);
    const realParent = fs.realpathSync.native(path.dirname(resolved));
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`${input.label} resolves outside the daemon-owned sessions directory`);
    }
    return path.join(realParent, input.basename);
  }
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`${input.label} is outside the daemon-owned sessions directory`);
  }
  return resolved;
}
