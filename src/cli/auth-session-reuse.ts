import type { CliFlags } from '@agent-device/contracts/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { resolveCliSessionAccess, summarizeCliSession, type AuthIo } from './auth-session.ts';

const CLI_SESSION_REUSE_REASONS = {
  // auth login could not reach the cloud to confirm the stored session.
  unverified: { reason: 'cli_session_unverified', commands: ['auth'] },
  // auth login confirmed the stored session, but could not save the credential the cloud rotated.
  renewalUnsaved: { reason: 'cli_session_renewal_unsaved', commands: ['auth'] },
} as const satisfies ReasonTable<'auth'>;

/**
 * The stored CLI session that `auth login` keeps instead of signing in again: issued by the origin a
 * fresh login would use, unexpired before and after the exchange, and accepted by its cloud with a
 * live access token. A session the cloud refuses at any step of the exchange is not reusable, so the
 * login proceeds. A cloud that cannot be asked fails the login, because the session can be neither
 * confirmed nor replaced.
 */
export async function readReusableCliSession(options: {
  stateDir: string;
  env: EnvMap;
  flags: CliFlags;
  io?: AuthIo;
}): Promise<
  | {
      authenticated: true;
      source: 'cli-session';
      sessionId: string;
      cloudBaseUrl: string;
      workspaceId?: string;
      accountId?: string;
      expiresAt?: string;
    }
  | undefined
> {
  const status = summarizeCliSession({ stateDir: options.stateDir, now: options.io?.now });
  if (!status.authenticated || status.expired) return undefined;
  let access: Awaited<ReturnType<typeof resolveCliSessionAccess>>;
  try {
    access = await resolveCliSessionAccess({ ...options, strict: true });
  } catch (error) {
    if (error instanceof AppError && error.code === 'UNAUTHORIZED') return undefined;
    throw new AppError(
      'COMMAND_FAILED',
      'The stored cloud CLI session could not be verified.',
      {
        reason: CLI_SESSION_REUSE_REASONS.unverified.reason,
        hint: 'Check the connection to the cloud and retry, or run agent-device auth login --force.',
      },
      error,
    );
  }
  if (!access) return undefined;
  if (!access.credentialSaved) {
    throw new AppError('COMMAND_FAILED', 'The renewed cloud CLI session could not be saved.', {
      reason: CLI_SESSION_REUSE_REASONS.renewalUnsaved.reason,
      hint: 'Run agent-device auth login --force to sign in again.',
    });
  }
  // The answer describes the session the cloud just accepted, never a file another command changed.
  return {
    authenticated: true,
    source: 'cli-session',
    sessionId: access.sessionId,
    cloudBaseUrl: access.cloudBaseUrl,
    ...(access.workspaceId ? { workspaceId: access.workspaceId } : {}),
    ...(access.accountId ? { accountId: access.accountId } : {}),
    ...(access.sessionExpiresAt ? { expiresAt: access.sessionExpiresAt } : {}),
  };
}
