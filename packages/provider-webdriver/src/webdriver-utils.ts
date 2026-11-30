import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import type { CliFlags } from '@agent-device/contracts/command';
import type {
  LeaseLifecycleContext,
  ProviderDeviceInstallOptions,
  ProviderDeviceInstallResult,
} from '@agent-device/contracts/device';
import {
  PROVIDER_DEVICE_ORIENTATIONS,
  PROVIDER_RESPONSE_REASONS,
  type ProviderDeviceOrientation,
} from '@agent-device/contracts/remote';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import { agentDeviceRequestHeaders } from './request-headers.ts';

/** Why an app upload to the provider failed. */
const WEBDRIVER_APP_UPLOAD_REASONS = {
  // The app upload to the provider's storage did not answer within its own deadline.
  hubAppUploadTimeout: { reason: 'hub_app_upload_timeout' },
  // The app upload to the provider's storage never completed its transport.
  hubAppUploadTransportFailed: { reason: 'hub_app_upload_transport_failed' },
  // `--provider-app` is a relative path and the request names no working directory to resolve it in.
  providerAppCwdMissing: { reason: 'provider_app_cwd_missing' },
} as const satisfies ReasonTable<'webdriver provider'>;

/** Best-effort release after a failure; a failed release rides along as `cleanupError`, never masks the primary. */
export async function releaseOnFailure(
  primaryError: unknown,
  release: () => Promise<unknown> | undefined,
): Promise<void> {
  try {
    await release();
  } catch (cleanupError) {
    if (primaryError instanceof AppError) {
      primaryError.details = { ...primaryError.details, cleanupError: errorMessage(cleanupError) };
    }
  }
}

export function basicAuthHeader(credentials: { username: string; accessKey: string }): string {
  return `Basic ${Buffer.from(`${credentials.username}:${credentials.accessKey}`).toString('base64')}`;
}

const PROVIDER_RESPONSE_ADMISSION_REASONS = {
  // A credential-bearing provider endpoint is neither HTTPS nor loopback HTTP.
  credentialEndpointUnsafe: { reason: 'provider_credential_endpoint_unsafe' },
} as const satisfies ReasonTable<'webdriver provider'>;

const LOOPBACK_HOSTS = new net.BlockList();
LOOPBACK_HOSTS.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_HOSTS.addAddress('::1', 'ipv6');
LOOPBACK_HOSTS.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

function isProviderLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  if (normalized === 'localhost') return true;
  if (net.isIPv4(normalized)) return LOOPBACK_HOSTS.check(normalized, 'ipv4');
  if (net.isIPv6(normalized)) return LOOPBACK_HOSTS.check(normalized, 'ipv6');
  return false;
}

/** Admit a credential-bearing provider URL before a request can send its first byte. */
export function requireAuthenticatedProviderEndpoint(endpoint: string | URL): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AppError('INVALID_ARGS', 'Provider endpoint must use HTTPS or loopback HTTP.', {
      reason: PROVIDER_RESPONSE_ADMISSION_REASONS.credentialEndpointUnsafe.reason,
    });
  }
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && isProviderLoopbackHostname(url.hostname)))
  ) {
    throw new AppError('INVALID_ARGS', 'Provider endpoint must use HTTPS or loopback HTTP.', {
      reason: PROVIDER_RESPONSE_ADMISSION_REASONS.credentialEndpointUnsafe.reason,
      endpoint: url.origin,
    });
  }
  return url;
}

export function trimLeadingSlash(value: string): string {
  let firstNonSlash = 0;
  while (firstNonSlash < value.length && value.charCodeAt(firstNonSlash) === 47) {
    firstNonSlash += 1;
  }
  return firstNonSlash === 0 ? value : value.slice(firstNonSlash);
}

export function trimTrailingSlash(value: string): string {
  let lastNonSlash = value.length - 1;
  while (lastNonSlash >= 0 && value.charCodeAt(lastNonSlash) === 47) {
    lastNonSlash -= 1;
  }
  return lastNonSlash === value.length - 1 ? value : value.slice(0, lastNonSlash + 1);
}

/** Appends `route` to the base's path; a query on the base is kept rather than swallowing the route. */
export function appendUrlPath(base: string | URL, route: string): URL {
  const url = new URL(base);
  url.pathname = `${trimTrailingSlash(url.pathname)}/${route}`;
  return url;
}

export function withTrailingSlash(url: URL): URL {
  if (url.pathname.endsWith('/')) return url;
  const copy = new URL(url);
  copy.pathname = `${copy.pathname}/`;
  return copy;
}

type HubCredentials = { username: string; accessKey: string };

const MAX_PROVIDER_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Bound provider answers even when a peer omits or lies about Content-Length. */
export async function readProviderTextBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder().decode(Buffer.concat(chunks, bytes));
      bytes += value.byteLength;
      if (bytes > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new AppError('COMMAND_FAILED', 'Provider response exceeds the size limit.', {
          reason: PROVIDER_RESPONSE_REASONS.tooLarge.reason,
          limitBytes: MAX_PROVIDER_RESPONSE_BYTES,
        });
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * A multipart form carrying the local app file under the hub's field name. Upload APIs take one
 * regular file, so anything else (an extracted `.app` directory, a missing path) is refused here,
 * before any request.
 */
export async function appFileUploadForm(
  appPath: string,
  fileField: string,
  hub: { provider: string; service: string },
): Promise<FormData> {
  const entry = await stat(appPath).catch(() => undefined);
  if (!entry?.isFile()) {
    throw new AppError(
      'INVALID_ARGS',
      `${hub.service} can only upload a regular app file: ${appPath}`,
      {
        provider: hub.provider,
        appPath,
        hint: 'Use an existing .ipa, .apk, or .aab file, or a .zip of the iOS simulator .app bundle.',
      },
    );
  }
  const form = new FormData();
  // A file-backed blob streams the build into the request instead of holding it in memory.
  form.set(fileField, await fs.openAsBlob(appPath), path.basename(appPath));
  return form;
}

/**
 * The total deadline for one app upload, from request start to answer. It is not an idle timeout:
 * a healthy upload that is still sending after 15 minutes is aborted too. Builds of a few hundred
 * MB on a slow uplink take minutes, so it is set well above that.
 */
const HUB_APP_UPLOAD_TIMEOUT_MS = 15 * 60_000;

/**
 * POSTs an app upload to a hosted hub and returns the hub's app reference. A 401/403 is
 * `UNAUTHORIZED`; any other non-2xx answer, a body that is not JSON, or one without a reference is
 * `COMMAND_FAILED` with the HTTP status. A transport failure or the upload deadline is
 * `COMMAND_FAILED` with its cause; the caller's own cancellation keeps its reason.
 */
export async function postHubAppUpload(
  form: FormData,
  options: {
    service: string;
    endpoint: string | URL;
    clientVersion: string;
    auth: HubCredentials;
    readAppReference: (body: unknown) => string | undefined;
  },
  signal?: AbortSignal,
): Promise<string> {
  const endpoint = requireAuthenticatedProviderEndpoint(options.endpoint);
  const timeoutSignal = AbortSignal.timeout(HUB_APP_UPLOAD_TIMEOUT_MS);
  let response: Response;
  let json: unknown;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...agentDeviceRequestHeaders(options.clientVersion),
        Authorization: basicAuthHeader(options.auth),
      },
      body: form,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    json = await readProviderJsonBody(response);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof AppError) throw error;
    const timedOut = timeoutSignal.aborted;
    throw new AppError(
      'COMMAND_FAILED',
      `${options.service} app upload failed.`,
      {
        reason: timedOut
          ? WEBDRIVER_APP_UPLOAD_REASONS.hubAppUploadTimeout.reason
          : WEBDRIVER_APP_UPLOAD_REASONS.hubAppUploadTransportFailed.reason,
        ...(timedOut ? { timeoutMs: HUB_APP_UPLOAD_TIMEOUT_MS } : {}),
        hint: `Check network access to the ${options.service} upload API, then retry.`,
      },
      error,
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new AppError('UNAUTHORIZED', `${options.service} rejected the app upload credentials.`, {
      status: response.status,
      hint: `Check the ${options.service} username and access key.`,
    });
  }
  const appReference = options.readAppReference(json)?.trim();
  if (!response.ok || !appReference) {
    throw new AppError('COMMAND_FAILED', `${options.service} app upload failed.`, {
      status: response.status,
      response: json,
    });
  }
  return appReference;
}

/** The `install` adapter of a hosted hub: upload the local build, then launch the hinted app. */
export function createHubUploadApp(
  upload: (appPath: string, signal?: AbortSignal) => Promise<string>,
): (params: {
  appPath: string;
  options?: ProviderDeviceInstallOptions;
  signal?: AbortSignal;
}) => Promise<ProviderDeviceInstallResult & { appReference: string }> {
  return async ({ appPath, options, signal }) => ({
    appReference: await upload(appPath, signal),
    bundleId: options?.appIdentifierHint,
    packageName: options?.packageNameHint,
    launchTarget: options?.appIdentifierHint ?? options?.packageNameHint,
  });
}

/**
 * Turns `--provider-app` into a reference the hub accepts: its own reference passes through in
 * canonical form when it fits the hub's grammar, public URLs pass through, and anything else must
 * be a local file to upload.
 */
export async function resolveHubAppReference(options: {
  service: string;
  app: string;
  cwd?: string;
  /** How the scheme reads in the error message, e.g. `a bs:// app id`. */
  referenceLabel: string;
  /**
   * The canonical spelling of the hub's own reference, or undefined when `app` is not one. Throws
   * when `app` uses the hub's scheme outside its grammar.
   */
  parseReference: (app: string) => string | undefined;
  uploadFile: (appPath: string, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}): Promise<string> {
  const { app } = options;
  const reference = options.parseReference(app);
  if (reference !== undefined) return reference;
  if (/^https?:\/\//i.test(app)) return app;
  const appPath = path.isAbsolute(app) ? app : path.resolve(requireAppCwd(options), app);
  if (!fs.existsSync(appPath)) {
    throw new AppError(
      'INVALID_ARGS',
      `${options.service} --provider-app must be ${options.referenceLabel}, URL, or existing local app path.`,
      { providerApp: app },
    );
  }
  return await options.uploadFile(appPath, options.signal);
}

// A relative app path needs the working directory of the client that named it; the daemon fills it
// from the request, and no ambient directory stands in for a request that names none.
function requireAppCwd(options: { service: string; app: string; cwd?: string }): string {
  if (options.cwd !== undefined) return options.cwd;
  throw new AppError(
    'INVALID_ARGS',
    `${options.service} --provider-app ${options.app} is a relative path and the request names no working directory; pass an absolute path.`,
    {
      providerApp: options.app,
      reason: WEBDRIVER_APP_UPLOAD_REASONS.providerAppCwdMissing.reason,
    },
  );
}

const PROVIDER_API_TIMEOUT_MS = 15_000;

/** Service name and remediation hints a verification failure carries. */
type ProviderJsonFailureHints = {
  service: string;
  unauthorizedHint: string;
  networkHint: string;
};

/**
 * Fetches JSON from a hosted provider's API during connection verification. A 401/403 is
 * `UNAUTHORIZED` with a credential hint, any other non-2xx or a body that is not JSON is
 * `COMMAND_FAILED` with the status, and a transport failure is wrapped so its cause survives
 * without leaking the credentials.
 */
export async function fetchProviderVerificationJson(
  endpoint: string | URL,
  options: {
    clientVersion: string;
    /** Omitted for a public catalog endpoint. */
    auth?: { username: string; accessKey: string };
    hints: ProviderJsonFailureHints;
  },
): Promise<unknown> {
  const admittedEndpoint = options.auth ? requireAuthenticatedProviderEndpoint(endpoint) : endpoint;
  const { service, unauthorizedHint, networkHint } = options.hints;
  const serviceHint = `Retry connect or check the ${service} service status.`;
  try {
    const response = await fetch(admittedEndpoint, {
      headers: {
        ...agentDeviceRequestHeaders(options.clientVersion),
        ...(options.auth ? { Authorization: basicAuthHeader(options.auth) } : {}),
      },
      signal: AbortSignal.timeout(PROVIDER_API_TIMEOUT_MS),
      redirect: options.auth ? 'error' : 'follow',
    });
    if (!response.ok) {
      const unauthorized = response.status === 401 || response.status === 403;
      throw new AppError(
        unauthorized ? 'UNAUTHORIZED' : 'COMMAND_FAILED',
        `${service} rejected connection verification.`,
        {
          status: response.status,
          hint: unauthorized ? unauthorizedHint : serviceHint,
        },
      );
    }
    const json = await readProviderJsonBody(response);
    if (json === undefined) {
      throw new AppError(
        'COMMAND_FAILED',
        `${service} connection verification answer was not JSON.`,
        { status: response.status, hint: serviceHint },
      );
    }
    return json;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      'COMMAND_FAILED',
      `${service} connection verification failed.`,
      { hint: networkHint },
      error,
    );
  }
}

/**
 * Fetches a provider's session-details JSON with basic auth under a deadline. A transport failure,
 * a non-2xx answer, or a body that is not a JSON object is `COMMAND_FAILED`.
 */
export async function fetchProviderSessionDetails(
  endpoint: string | URL,
  options: {
    clientVersion: string;
    auth: { username: string; accessKey: string };
    service: string;
  },
): Promise<Record<string, unknown>> {
  const admittedEndpoint = requireAuthenticatedProviderEndpoint(endpoint);
  let response: Response;
  let json: unknown;
  try {
    response = await fetch(admittedEndpoint, {
      headers: {
        ...agentDeviceRequestHeaders(options.clientVersion),
        Authorization: basicAuthHeader(options.auth),
      },
      signal: AbortSignal.timeout(PROVIDER_API_TIMEOUT_MS),
      redirect: 'error',
    });
    json = await readProviderJsonBody(response);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      'COMMAND_FAILED',
      `${options.service} session details lookup failed.`,
      { hint: `Check network access to the ${options.service} API, then retry.` },
      error,
    );
  }
  const details =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : undefined;
  if (!response.ok || !details) {
    throw new AppError('COMMAND_FAILED', `${options.service} session details lookup failed.`, {
      status: response.status,
      response: json,
    });
  }
  return details;
}

/** A provider response body parsed as JSON, or `undefined` when it is empty or not JSON (a gateway error page). */
async function readProviderJsonBody(response: Response): Promise<unknown> {
  const text = await readProviderTextBody(response);
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** `1.0` and `1` name the same OS release on BrowserStack's catalog. */
export function sameOsVersion(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/(?:\.0)+$/, '');
  return normalize(left) === normalize(right);
}

/** Validates a device-orientation flag against the shared enum before it reaches a hub that would ignore it. */
export function requireProviderDeviceOrientation(
  spec: { flag: string; capability: string },
  value: string,
): ProviderDeviceOrientation {
  const match = PROVIDER_DEVICE_ORIENTATIONS.find((orientation) => orientation === value);
  if (match) return match;
  throw new AppError('INVALID_ARGS', `Invalid ${spec.flag} value: ${value}.`, {
    hint: `Use ${PROVIDER_DEVICE_ORIENTATIONS.join('|')}.`,
    flag: spec.flag,
    capability: spec.capability,
  });
}

/** Lease-flag and credential readers every hosted-WebDriver provider shares. */
export function requireRequest(
  req: LeaseLifecycleContext | undefined,
  providerLabel: string,
): LeaseLifecycleContext {
  if (req) return req;
  throw new AppError(
    'INVALID_ARGS',
    `${providerLabel} lease allocation requires provider profile flags on the request.`,
  );
}

export function requireRequestPlatform(
  req: LeaseLifecycleContext,
  providerLabel: string,
): 'android' | 'ios' {
  const platform = req.flags?.platform;
  if (platform === 'android' || platform === 'ios') return platform;
  throw new AppError('INVALID_ARGS', `${providerLabel} requires --platform ios|android.`);
}

export function requireFlag(req: LeaseLifecycleContext, key: string, message: string): string {
  const value = readFlag(req, key);
  if (value) return value;
  throw new AppError('INVALID_ARGS', message);
}

export function readFlag(req: LeaseLifecycleContext, key: string): string | undefined {
  const value = req.flags?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A whitespace-only credential is missing, not one the provider should reject later. */
export function requireEnv<Key extends string>(
  env: Readonly<Partial<Record<Key, string>>>,
  key: Key,
  providerLabel: string,
): string {
  const value = env[key];
  if (value?.trim()) return value;
  throw new AppError('INVALID_ARGS', `${providerLabel} requires ${key} in the environment.`);
}

/** Connect-time flag readers every hosted-WebDriver provider shares; errors name the command. */
export function requireConnectPlatform(flags: CliFlags, provider: string): 'android' | 'ios' {
  if (flags.platform === 'android' || flags.platform === 'ios') return flags.platform;
  throw new AppError('INVALID_ARGS', `connect ${provider} requires --platform ios|android.`);
}

export function requireConnectFlag(
  value: string | undefined,
  provider: string,
  flag: string,
): string {
  if (value?.trim()) return value;
  throw new AppError('INVALID_ARGS', `connect ${provider} requires ${flag}.`);
}

/** A local app artifact resolved against `cwd`; `connect` refuses a path that is not a file. */
export function resolveLocalAppArtifact(app: string, cwd: string, service: string): string {
  const resolved = path.resolve(cwd, app);
  if (fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) return resolved;
  throw new AppError('INVALID_ARGS', `${service} app file not found: ${resolved}`);
}
