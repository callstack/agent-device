import { randomUUID } from 'node:crypto';
import { AppError } from '@agent-device/kernel/errors';
import { CLI_SESSION_FORMAT_VERSION, type CliSessionRecord } from './cli-session-format.ts';
import { containsCloudCredential } from './cloud-response.ts';

export type DeviceAuthPollResponse = {
  status?: string;
  error?: string | null;
  accessToken?: string;
  expiresAt?: string;
  cliSession?: {
    id?: string;
    refreshCredential?: string;
    refreshToken?: string;
    workspaceId?: string;
    accountId?: string;
    name?: string;
    expiresAt?: string;
  };
};

/**
 * Reads the access token and the CLI session record an approved device authorization returns. An
 * approval without both credentials, or with an identity that echoes one, is refused.
 */
export function readDeviceAuthApproval(options: {
  approved: DeviceAuthPollResponse;
  cloudBaseUrl: string;
  nowIso: string;
}): { accessToken: string; expiresAt?: string; session: CliSessionRecord } {
  const { approved } = options;
  const cliSession = approved.cliSession ?? {};
  const refreshCredential = cliSession.refreshCredential ?? cliSession.refreshToken;
  if (!hasToken(approved.accessToken) || !hasToken(refreshCredential)) {
    throw new AppError('UNAUTHORIZED', 'Device authorization did not return CLI credentials.');
  }
  const accessToken = approved.accessToken.trim();
  const session: CliSessionRecord = {
    version: CLI_SESSION_FORMAT_VERSION,
    id: cliSession.id ?? randomUUID(),
    cloudBaseUrl: options.cloudBaseUrl,
    workspaceId: cliSession.workspaceId,
    accountId: cliSession.accountId,
    name: cliSession.name,
    refreshCredential,
    createdAt: options.nowIso,
    expiresAt: cliSession.expiresAt,
  };
  if (
    !hasToken(session.id) ||
    containsCloudCredential([session.id, session.accountId], [accessToken, refreshCredential])
  ) {
    throw new AppError('UNAUTHORIZED', 'The hosted login did not return a valid identity.');
  }
  // Only a nonempty string counts as the approval's access-token expiry, so it is omitted for any
  // other value: one would reach `Date.parse` as a foreign object, which throws there after the
  // session is already saved. A string that cannot be read is kept: `isExpired` calls such a token
  // expired, so the login exchanges it instead of handing back a token of unknown age.
  return {
    accessToken,
    ...(hasToken(approved.expiresAt) ? { expiresAt: approved.expiresAt } : {}),
    session,
  };
}

function hasToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
