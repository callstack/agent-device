import { randomUUID } from 'node:crypto';
import { AppError } from '@agent-device/kernel/errors';
import { CLI_SESSION_FORMAT_VERSION, type CliSessionRecord } from './cli-session-format.ts';
import { asCloudRecord, containsCloudCredential, isCloudText } from './cloud-response.ts';

/**
 * Reads the access token and the CLI session record an approved device authorization returns. An
 * approval without both credentials, or with an identity that echoes one, is refused.
 */
export function readDeviceAuthApproval(options: {
  approved: Record<string, unknown>;
  cloudBaseUrl: string;
  nowIso: string;
}): { accessToken: string; expiresAt?: string; session: CliSessionRecord } {
  const { approved } = options;
  const cliSession = asCloudRecord(approved.cliSession) ?? {};
  const refreshCredential = cliSession.refreshCredential ?? cliSession.refreshToken;
  if (!isCloudText(approved.accessToken) || !isCloudText(refreshCredential)) {
    throw new AppError('UNAUTHORIZED', 'Device authorization did not return CLI credentials.');
  }
  const accessToken = approved.accessToken.trim();
  const id = cliSession.id ?? randomUUID();
  const accountId = cliSession.accountId ?? undefined;
  if (
    typeof id !== 'string' ||
    (accountId !== undefined && typeof accountId !== 'string') ||
    containsCloudCredential([id, accountId], [accessToken, refreshCredential])
  ) {
    throw new AppError('UNAUTHORIZED', 'The hosted login did not return a valid identity.');
  }
  const session: CliSessionRecord = {
    version: CLI_SESSION_FORMAT_VERSION,
    id,
    cloudBaseUrl: options.cloudBaseUrl,
    workspaceId: optionalString(cliSession.workspaceId),
    accountId,
    name: optionalString(cliSession.name),
    refreshCredential,
    createdAt: options.nowIso,
    expiresAt: optionalString(cliSession.expiresAt),
  };
  // Only a nonempty string counts as the approval's access-token expiry, so it is omitted for any
  // other value: one would reach `Date.parse` as a foreign object, which throws there after the
  // session is already saved. A string that cannot be read is kept: `isExpired` calls such a token
  // expired, so the login exchanges it instead of handing back a token of unknown age.
  return {
    accessToken,
    ...(isCloudText(approved.expiresAt) ? { expiresAt: approved.expiresAt } : {}),
    session,
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
