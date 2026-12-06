import { createHash } from 'node:crypto';
import { lstatIfPresent } from '@agent-device/host-kit/file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  DEFAULT_CLOUD_BASE_URL,
  detectAuthMode,
  loginWithDeviceAuth,
  readStoredCliSession,
  resolveCliSessionAccess,
  resolveCliSessionPath,
} from '../auth-session.ts';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import { containsCloudCredential } from '../cloud-response.ts';
import { parseCloudOrigin } from '../cloud-origin.ts';
import { cloudApiKeyRequired, resolveBoundCloudApiKey } from './cloud-catalog-access.ts';
import {
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_REASONS,
  readCloudConnection,
  samePairedBooking,
  type CloudConnectionRecord,
} from './cloud-connection-record.ts';

const CLOUD_ACCESS_REASONS = {
  // A hosted connection already records the API origin that owns its lease.
  savedOriginMismatch: { reason: 'cloud_origin_mismatch', commands: ['connect'] },
} as const satisfies ReasonTable<'cloud access'>;

export type HostedCloudAccess = {
  accessToken: string;
  cloudBaseUrl: string;
  accountBinding: string;
  credentials?: ReadonlySet<string>;
};

/** The identity a caller presents to a hosted connection: the cloud origin and its account. */
export type CloudCallerIdentity = Pick<HostedCloudAccess, 'cloudBaseUrl' | 'accountBinding'>;

export function hostedCloudAccountBinding(access: CloudCallerIdentity): string {
  return access.accountBinding;
}

function identityDigest(kind: string, value: string): string {
  return `${kind}:${createHash('sha256').update(value).digest('hex')}`;
}

export function matchesHostedCloudAccount(access: CloudCallerIdentity, binding: string): boolean {
  const current = hostedCloudAccountBinding(access);
  return (
    current === binding ||
    (binding.startsWith('account:') &&
      current === identityDigest('account-sha256', binding.slice('account:'.length)))
  );
}

function bindHostedLogin(
  accountId: unknown,
  sessionId: unknown,
  credentials: ReadonlySet<string>,
): string {
  if (
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    containsCloudCredential([accountId, sessionId], [...credentials])
  ) {
    throw new AppError('UNAUTHORIZED', 'The hosted login did not return a valid identity.');
  }
  return hostedLoginBinding(accountId, sessionId);
}

function hostedLoginBinding(accountId: unknown, sessionId: string): string {
  return typeof accountId === 'string' && accountId.trim()
    ? identityDigest('account-sha256', accountId)
    : identityDigest('login-sha256', sessionId);
}

/**
 * The one identity rule for a saved hosted connection: the caller's cloud origin and account must
 * be the ones that booked it. A booking saved without an account binding matches any account.
 */
export function assertCloudConnectionCaller(
  booking: Pick<CloudConnectionRecord, 'origin' | 'accountBinding'>,
  caller: CloudCallerIdentity,
): void {
  if (
    caller.cloudBaseUrl !== booking.origin ||
    (booking.accountBinding !== undefined &&
      !matchesHostedCloudAccount(caller, booking.accountBinding))
  ) {
    throw credentialMismatch();
  }
}

/**
 * The identity a caller presents to a saved hosted booking, read without contacting the cloud: its
 * API key, otherwise its stored CLI login, even an expired one, so a login replaced by another
 * account is another identity. A caller with neither presents none.
 */
export function readCloudCaller(
  stateDir: string,
  env: EnvMap,
  savedOrigin: string,
): CloudCallerIdentity | undefined {
  if (!presentsCloudCredential(stateDir, env)) return undefined;
  return readCallerIdentity(env, savedOrigin, readStoredCliSession(stateDir));
}

/**
 * What a caller does with a saved hosted booking: `use` reads its details or sends its saved
 * credentials; `clear` removes only local state.
 */
export type HostedCallerPurpose = 'use' | 'clear';

/** A booking's recorded identity: its origin, and the account that booked it when known. */
export type HostedBooking = Pick<CloudConnectionRecord, 'origin' | 'accountBinding'>;

/**
 * The one local admission for a saved hosted booking, decided without contacting the cloud.
 *
 * A credential that verifiably names another identity is always refused. Only a booking that
 * records its account can verify a caller: `use` then admits the matching credential, and a caller
 * without any, but refuses everything on a booking without that binding. `clear` refuses only the
 * verified mismatch, so a lost, rotated or unverifiable credential can still clear local state, and
 * uses the saved credentials only when the booking records its account. `booking` is undefined when
 * hosted files exist but neither a record nor saved state names an identity: a caller presenting a
 * credential is then refused, and one without may clear local state.
 */
export function admitHostedCaller(
  options: { stateDir: string; env: EnvMap; booking: HostedBooking | undefined },
  purpose: HostedCallerPurpose,
): { mayUseSavedCredentials: boolean } {
  const { stateDir, env, booking } = options;
  if (!booking) {
    if (purpose === 'use' || presentsCloudCredential(stateDir, env)) throw credentialMismatch();
    return { mayUseSavedCredentials: false };
  }
  const caller = readCloudCallerForPurpose(stateDir, env, booking.origin, purpose);
  if (caller === 'unverified') return { mayUseSavedCredentials: false };
  if (caller) assertCloudConnectionCaller(booking, caller);
  const verifiable = booking.accountBinding !== undefined;
  if (purpose === 'use' && !verifiable) throw credentialMismatch();
  return { mayUseSavedCredentials: verifiable };
}

/**
 * Admits a caller to use the saved booking that `binding` names. The record must still pair with
 * that binding, so a replacement between the two reads is refused, not mixed.
 */
export function admitPairedHostedCaller(
  location: { stateDir: string; session: string },
  binding: Pick<CloudSessionBinding, 'generation' | 'id'>,
  env: EnvMap,
): void {
  const record = readCloudConnection(location);
  if (!record || !samePairedBooking(binding, record)) {
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  }
  admitHostedCaller({ stateDir: location.stateDir, env, booking: record }, 'use');
}

function readStoredLogin(stateDir: string): ReturnType<typeof readStoredCliSession> {
  const stored = readStoredCliSession(stateDir);
  if (stored !== null) return stored;
  try {
    return lstatIfPresent(resolveCliSessionPath(stateDir)) ? 'unverified' : null;
  } catch {
    return 'unverified';
  }
}

function presentsCloudCredential(stateDir: string, env: EnvMap): boolean {
  return Boolean(env.AGENT_DEVICE_CLOUD_API_KEY?.trim() || readStoredCliSession(stateDir));
}

function credentialMismatch() {
  return cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
}

function readCloudCallerForPurpose(
  stateDir: string,
  env: EnvMap,
  savedOrigin: string,
  purpose: HostedCallerPurpose,
): CloudCallerIdentity | 'unverified' | undefined {
  const hasApiKey = Boolean(env.AGENT_DEVICE_CLOUD_API_KEY?.trim());
  const login = hasApiKey ? null : readStoredLogin(stateDir);
  if (!hasApiKey) {
    if (!login) return undefined;
    if (login === 'unverified' && purpose === 'clear') return 'unverified';
  }
  return readCallerIdentity(env, savedOrigin, login);
}

function readCallerIdentity(
  env: EnvMap,
  savedOrigin: string,
  login: ReturnType<typeof readStoredCliSession>,
): CloudCallerIdentity {
  // Another configured origin or key origin is another identity, not a malformed request.
  let cloudBaseUrl: string;
  let key: string | undefined;
  try {
    cloudBaseUrl = resolveHostedOrigin(env, savedOrigin).cloudBaseUrl;
    key = resolveBoundCloudApiKey(env, cloudBaseUrl, hostedOriginMismatch);
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === CLOUD_ACCESS_REASONS.savedOriginMismatch.reason
    ) {
      throw credentialMismatch();
    }
    throw error;
  }
  if (key) return { cloudBaseUrl, accountBinding: identityDigest('api-key', key) };
  // A login file that does not establish its issuer establishes no account either.
  if (!login || login === 'unverified') throw credentialMismatch();
  return {
    cloudBaseUrl: URL.parse(login.cloudBaseUrl)?.origin ?? login.cloudBaseUrl,
    accountBinding: hostedLoginBinding(login.accountId, login.id),
  };
}

export async function resolveHostedCloudAccess(options: {
  stateDir: string;
  env: EnvMap;
  noLogin?: boolean;
  savedOrigin?: string;
  interactive?: boolean;
}): Promise<HostedCloudAccess> {
  const { env, stateDir, savedOrigin } = options;
  const { cloudBaseUrl, authEnv } = resolveHostedOrigin(env, savedOrigin);
  const key = resolveBoundCloudApiKey(env, cloudBaseUrl, hostedOriginMismatch);
  if (key) {
    return {
      accessToken: key,
      cloudBaseUrl,
      accountBinding: identityDigest('api-key', key),
    };
  }
  const flags = { json: false, help: false, version: false };
  const access = await readHostedLogin({ env: authEnv, stateDir, flags });
  if (access) {
    const credentials = new Set([access.accessToken, ...(access.catalogCredentials ?? [])]);
    return {
      accessToken: access.accessToken,
      accountBinding: bindHostedLogin(access.accountId, access.sessionId, credentials),
      cloudBaseUrl: parseCloudOrigin(access.cloudBaseUrl),
      credentials,
    };
  }
  if (!options.interactive || options.noLogin || detectAuthMode(authEnv) === 'non-interactive')
    throw cloudApiKeyRequired();
  const login = await loginWithDeviceAuth({
    env: authEnv,
    stateDir,
    flags,
    requiresLiveToken: true,
  });
  const credentials = new Set([login.accessToken, login.session.refreshCredential]);
  return {
    cloudBaseUrl: parseCloudOrigin(login.session.cloudBaseUrl),
    accessToken: login.accessToken,
    accountBinding: bindHostedLogin(login.session.accountId, login.session.id, credentials),
    credentials,
  };
}

function resolveHostedOrigin(env: EnvMap, savedOrigin: string | undefined) {
  const configured = env.AGENT_DEVICE_CLOUD_BASE_URL;
  const configuredOrigin =
    configured === undefined
      ? undefined
      : parseCloudOrigin(configured, 'AGENT_DEVICE_CLOUD_BASE_URL');
  const pinnedOrigin = savedOrigin === undefined ? undefined : parseCloudOrigin(savedOrigin);
  if (pinnedOrigin && configuredOrigin) assertSameHostedOrigin(configuredOrigin, pinnedOrigin);
  return {
    cloudBaseUrl: pinnedOrigin ?? configuredOrigin ?? DEFAULT_CLOUD_BASE_URL,
    authEnv: pinnedOrigin ? { ...env, AGENT_DEVICE_CLOUD_BASE_URL: pinnedOrigin } : env,
  };
}

async function readHostedLogin(options: Parameters<typeof resolveCliSessionAccess>[0]) {
  try {
    return await resolveCliSessionAccess({ ...options, catalog: true });
  } catch (error) {
    if (error instanceof AppError && error.code === 'UNAUTHORIZED') {
      throw new AppError(error.code, error.message, {
        ...error.details,
        hint: cloudApiKeyRequired().details?.hint,
      });
    }
    throw error;
  }
}

function assertSameHostedOrigin(configured: string, saved: string): void {
  if (configured === saved) return;
  throw hostedOriginMismatch();
}

function hostedOriginMismatch(): AppError {
  return new AppError(
    'INVALID_ARGS',
    'Cloud API origin differs from the credential or saved connection.',
    {
      reason: CLOUD_ACCESS_REASONS.savedOriginMismatch.reason,
    },
  );
}
