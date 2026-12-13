import { AppError } from '@agent-device/kernel/errors';
import { isCanonicalSessionSegment } from '@agent-device/host-kit/session-paths';
import type { AppLogRuntimeHost, AppLogStartInput } from '@agent-device/contracts/app-log-runtime';

export type AppLogArtifactPaths = Readonly<{
  outputPath: string;
  pidPath?: string;
  /** Absent only on a descriptor written before app logs were scoped to a session lifetime. */
  lifetimeId?: string;
}>;

export function appLogSessionArtifactsMatch(
  host: Pick<AppLogRuntimeHost, 'artifacts'>,
  sessionId: string,
  paths: AppLogArtifactPaths,
): boolean {
  const expected = host.artifacts.resolveSession(sessionId, paths.lifetimeId);
  return (
    paths.outputPath === expected.outputPath &&
    (paths.pidPath === undefined || paths.pidPath === expected.pidPath)
  );
}

export function assertAppLogSessionArtifacts(
  host: Pick<AppLogRuntimeHost, 'artifacts'>,
  input: AppLogStartInput,
): void {
  if (appLogSessionArtifactsMatch(host, input.sessionId, input)) return;
  throw new AppError('INVALID_ARGS', 'App-log paths do not match the owning session');
}

/**
 * Decodes the `lifetimeId` field of a persisted app-log descriptor: `{}` when it is absent (a
 * legacy, address-scoped descriptor), or undefined when it cannot name one lifetime directory.
 */
export function decodeAppLogLifetimeId(
  value: unknown,
): Readonly<{ lifetimeId?: string }> | undefined {
  if (value === undefined) return {};
  return typeof value === 'string' && isCanonicalSessionSegment(value)
    ? { lifetimeId: value }
    : undefined;
}
