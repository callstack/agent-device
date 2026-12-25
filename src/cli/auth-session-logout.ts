import fs from 'node:fs';
import { writeStderrBestEffort } from '@agent-device/host-kit/stderr';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  CLI_SESSION_REFRESH_PATH,
  readCliSession,
  resolveCliSessionPath,
  withCliSessionLock,
} from './auth-session.ts';
import type { CliSessionRecord } from './cli-session-format.ts';
import { parseCloudOrigin } from './cloud-origin.ts';
import {
  asCloudRecord,
  fetchCloudApi,
  isCloudText,
  readBoundedCloudJson,
} from './cloud-response.ts';

const MAX_LOGOUT_RESPONSE_BYTES = 64 * 1024;

type LogoutResult = { removed: boolean; cloudSessionEnded: boolean; changed?: true };

function logoutTarget(stateDir: string, filePath: string) {
  const file = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!file) return undefined;
  const session = readCliSession({ stateDir });
  if (session) {
    try {
      return { session, issuer: parseCloudOrigin(session.cloudBaseUrl), file };
    } catch {
      // A malformed issuer permits local cleanup only.
    }
  }
  return { session: null, issuer: null, file };
}

type LogoutTarget = NonNullable<ReturnType<typeof logoutTarget>>;

function sameLogin(before: LogoutTarget, current: LogoutTarget): boolean {
  if (before.session && current.session) {
    return before.issuer === current.issuer && before.session.id === current.session.id;
  }
  // With no verified identity, only remove the same unreadable or legacy file.
  return (
    !before.session &&
    !current.session &&
    before.file.dev === current.file.dev &&
    before.file.ino === current.file.ino
  );
}

export async function removeCliSession({
  stateDir,
  env,
}: {
  stateDir: string;
  env: EnvMap;
}): Promise<LogoutResult> {
  const filePath = resolveCliSessionPath(stateDir);
  const absent = { removed: false, cloudSessionEnded: false };
  const before = logoutTarget(stateDir, filePath);
  if (!before) return absent;
  const session = await withCliSessionLock(stateDir, () => {
    const current = logoutTarget(stateDir, filePath);
    if (!current) return undefined;
    if (!sameLogin(before, current)) return 'changed' as const;
    fs.rmSync(filePath, { force: true });
    return current.session;
  });
  if (session === undefined) return absent;
  if (session === 'changed') return { ...absent, changed: true };
  const cloudSessionEnded = session
    ? await endCloudSession(session, env).catch(() => false)
    : false;
  return { removed: true, cloudSessionEnded };
}

async function endCloudSession(session: CliSessionRecord, env: EnvMap): Promise<boolean> {
  const { admitCredentialDestination } =
    await import('@agent-device/host-kit/credential-admission');
  admitCredentialDestination(session.cloudBaseUrl, env);
  writeStderrBestEffort(
    'Local login removed. Ending the cloud session and devices booked with it. If interrupted, revoke the session in the cloud dashboard.\n',
  );
  const signal = AbortSignal.timeout(5_000);
  const refresh = await fetchCloudApi(new URL(CLI_SESSION_REFRESH_PATH, session.cloudBaseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshCredential: session.refreshCredential }),
    signal,
  });
  const body = asCloudRecord(await readBoundedCloudJson(refresh, MAX_LOGOUT_RESPONSE_BYTES));
  if (!body || (!refresh.ok && ![400, 401, 403].includes(refresh.status))) return false;
  const marker = body.status ?? body.error;
  if (marker !== undefined) return marker === 'revoked' || marker === 'expired';
  if (!refresh.ok || !isCloudText(body.accessToken)) return false;
  const response = await fetchCloudApi(new URL('/v1/cli-session', session.cloudBaseUrl), {
    method: 'DELETE',
    headers: { authorization: `Bearer ${body.accessToken.trim()}` },
    signal,
  });
  const result = asCloudRecord(await readBoundedCloudJson(response, MAX_LOGOUT_RESPONSE_BYTES));
  return response.status === 200 && result?.revoked === true;
}
