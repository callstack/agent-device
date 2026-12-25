import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { AppError } from '@agent-device/kernel/errors';
import { loginWithDeviceAuth, summarizeCliSession } from '../auth-session.ts';
import { removeCliSession } from '../auth-session-logout.ts';
import { readReusableCliSession } from '../auth-session-reuse.ts';
import { writeCommandOutput } from './shared.ts';
import type { ClientCommandHandler } from './router-types.ts';

export const authCommand: ClientCommandHandler = async ({ positionals, flags, host }) => {
  const subcommand = positionals[0] ?? 'status';
  const stateDir = resolveDaemonPaths(flags.stateDir, {
    cwd: host.cwd,
    env: host.env,
  }).baseDir;
  if (subcommand === 'status') {
    const status = summarizeCliSession({ stateDir });
    await writeCommandOutput(flags, status, () => renderAuthStatus(status));
    return true;
  }
  if (subcommand === 'login') {
    const existing = flags.force
      ? undefined
      : await readReusableCliSession({ stateDir, env: host.env, flags });
    if (existing) {
      const data = { ...existing, alreadyAuthenticated: true };
      await writeCommandOutput(flags, data, () =>
        [
          `Already authenticated with cloud CLI session${existing.accountId ? ` for account ${existing.accountId}` : ''}.`,
          'Run agent-device auth login --force to sign in again.',
        ].join('\n'),
      );
      return true;
    }
    const login = await loginWithDeviceAuth({
      stateDir,
      flags,
      commandLabel: 'agent-device auth login',
      env: host.env,
    });
    const data = {
      authenticated: true,
      source: 'cli-session',
      sessionId: login.session.id,
      cloudBaseUrl: login.session.cloudBaseUrl,
      workspaceId: login.session.workspaceId,
      accountId: login.session.accountId,
      expiresAt: login.session.expiresAt,
      agentTokenExpiresAt: login.expiresAt,
    };
    await writeCommandOutput(flags, data, () => 'Authenticated with cloud CLI session.');
    return true;
  }
  if (subcommand === 'logout') {
    const result = await removeCliSession({ stateDir, env: host.env });
    const data = {
      authenticated: result.changed ? summarizeCliSession({ stateDir }).authenticated : false,
      ...result,
      ...(result.removed && !result.cloudSessionEnded
        ? { hint: 'Revoke the session in the cloud dashboard.' }
        : {}),
    };
    await writeCommandOutput(flags, data, () => {
      if (result.changed) return 'The stored login changed. Logout skipped.';
      if (!result.removed) return 'No stored cloud CLI session.';
      return result.cloudSessionEnded
        ? 'Removed the local login. The cloud session has ended.'
        : 'Removed the local login, but could not end the cloud session. Revoke it in the cloud dashboard.';
    });
    return true;
  }
  throw new AppError('INVALID_ARGS', 'auth accepts only: status, login, logout');
};

function renderAuthStatus(status: ReturnType<typeof summarizeCliSession>): string {
  if (!status.authenticated) return 'Not authenticated.';
  const lines = [
    'Authenticated with cloud CLI session.',
    `cloud=${status.cloudBaseUrl}`,
    `session=${status.sessionId}`,
    status.workspaceId ? `workspace=${status.workspaceId}` : null,
    status.accountId ? `account=${status.accountId}` : null,
    status.expiresAt ? `expiresAt=${status.expiresAt}` : null,
    status.expired ? 'status=expired' : null,
  ];
  return lines.filter((line): line is string => Boolean(line)).join('\n');
}
