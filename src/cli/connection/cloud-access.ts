import { createHash } from 'node:crypto';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  DEFAULT_CLOUD_BASE_URL,
  detectAuthMode,
  loginWithDeviceAuth,
  readStoredCliSession,
  resolveCliSessionAccess,
} from '../auth-session.ts';
import { containsCloudCredential } from '../cloud-response.ts';
import { parseCloudOrigin } from '../cloud-origin.ts';
import { cloudApiKeyRequired, resolveBoundCloudApiKey } from './cloud-catalog-access.ts';
import {
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_REASONS,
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
  const login = readStoredCliSession(stateDir);
  if (!env.AGENT_DEVICE_CLOUD_API_KEY?.trim() && !login) return undefined;
  return readCallerIdentity(env, savedOrigin, login);
}

/**
 * How a caller stands toward a saved hosted booking. `verified` matched the account that booked
 * it. `credentialless` presented no credential, which keeps `disconnect --forget` available after
 * a lost or rotated credential.
 */
export type CloudCallerAdmission = 'verified' | 'credentialless';

/**
 * Applies the identity rule without contacting the cloud. A caller whose credential names another
 * identity is refused, and so is any credential when the booking's account binding is missing,
 * because nothing can verify it.
 */
export function admitCloudConnectionCaller(options: {
  stateDir: string;
  env: EnvMap;
  booking: Pick<CloudConnectionRecord, 'origin' | 'accountBinding'>;
}): CloudCallerAdmission {
  const { stateDir, env, booking } = options;
  const caller = readCloudCaller(stateDir, env, booking.origin);
  if (!caller) return 'credentialless';
  assertCloudConnectionCaller(booking, caller);
  if (booking.accountBinding === undefined) throw credentialMismatch();
  return 'verified';
}

/**
 * Whether an admitted caller may see the booking's details or use its saved credentials: a
 * verified caller may, and so may a caller without a credential when the booking records its
 * account. Without that binding, a caller without a credential may only clear local state.
 */
export function mayUseCloudConnection(
  admission: CloudCallerAdmission,
  booking: Pick<CloudConnectionRecord, 'accountBinding'>,
): boolean {
  return admission === 'verified' || booking.accountBinding !== undefined;
}

/** Admits a caller to the booking's details and saved credentials, or refuses it. */
export function requireCloudConnectionUse(
  options: Parameters<typeof admitCloudConnectionCaller>[0],
): void {
  if (!mayUseCloudConnection(admitCloudConnectionCaller(options), options.booking)) {
    throw credentialMismatch();
  }
}

function credentialMismatch() {
  return cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.credentialMismatch.reason);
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
