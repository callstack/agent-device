import type { EnvMap } from '@agent-device/kernel/source-value';
import { setTimeout } from 'node:timers/promises';
import type { CloudArtifact, CloudArtifactsResult } from '@agent-device/contracts/observability';
import { AppError } from '@agent-device/kernel/errors';
import {
  admitCredentialedEndpoint,
  appendUrlPath,
  appFileUploadForm,
  cloudArtifactsReadyOrPending,
  createHubUploadApp,
  fetchProviderSessionDetails,
  postHubAppUpload,
  resolveHubAppReference,
  urlArtifactFromDetails,
} from '@agent-device/provider-webdriver/plugin';
import type {
  CloudWebDriverCapabilityOverrides,
  CloudWebDriverUploadApp,
} from '@agent-device/provider-webdriver/plugin';
import {
  PROVIDER,
  canonicalBrowserStackAppReference,
  isBrowserStackAppReference,
} from './providers.ts';

export const BROWSERSTACK_APP_AUTOMATE_ENDPOINT = 'https://hub-cloud.browserstack.com/wd/hub/';
export const BROWSERSTACK_APP_UPLOAD_ENDPOINT =
  'https://api-cloud.browserstack.com/app-automate/upload';
const BROWSERSTACK_SESSION_DETAILS_ENDPOINT =
  'https://api-cloud.browserstack.com/app-automate/sessions';
/** REST path suffix that returns the session HAR, appended after `<sessions-endpoint>/<sessionId>`. */
const BROWSERSTACK_NETWORK_LOGS_PATH_SUFFIX = 'networklogs';
/**
 * Network logs are build-scoped and served from the `api` host, not the `api-cloud` host the session
 * details come from — the same shape as `appium_logs_url` and `device_logs_url`. The session-details
 * endpoint returns an HTML 404 for this path, which reads as "not recorded" rather than "wrong URL".
 */
const BROWSERSTACK_BUILDS_ENDPOINT = 'https://api.browserstack.com/app-automate/builds';
export const BROWSERSTACK_CAPABILITY_OVERRIDES = {
  install: {
    support: 'partial',
    note: 'Local app artifacts are uploaded to BrowserStack App Automate, then installed with Appium.',
  },
  portReverse: {
    support: 'unsupported',
    note: 'Use BrowserStack Local for network tunneling; agent-device port reverse is not available.',
  },
  artifacts: {
    support: 'supported',
    note: 'BrowserStack session details expose provider-hosted video, Appium logs, device logs, and dashboard links.',
  },
} as const satisfies CloudWebDriverCapabilityOverrides;

export type BrowserStackCapabilitiesOptions = {
  deviceName: string;
  osVersion: string;
  app?: string;
  projectName?: string;
  buildName: string;
  sessionName: string;
  /** Vendor device-feature capabilities, already projected onto their `bstack:options` keys. */
  deviceFeatures?: Record<string, unknown>;
  configured?: Record<string, unknown>;
};

export type BrowserStackSessionDetailsOptions = {
  clientVersion: string;
  env: Readonly<EnvMap>;
  username: string;
  accessKey: string;
  endpoint?: string | URL;
  /** Bounds the post-session wait for BrowserStack to finalise the network-log HAR. */
  networkLogsTimeoutMs?: number;
  networkLogsPollIntervalMs?: number;
};

export async function listBrowserStackCloudArtifacts(
  provider: string,
  providerSessionId: string | undefined,
  options: BrowserStackSessionDetailsOptions,
): Promise<CloudArtifactsResult | undefined> {
  if (!providerSessionId) return undefined;
  const details = await fetchBrowserStackSessionDetails(providerSessionId, options);
  const artifacts = mapBrowserStackArtifacts(provider, providerSessionId, details);
  return cloudArtifactsReadyOrPending({
    provider,
    providerSessionId,
    artifacts,
    pendingMessage: 'BrowserStack artifacts are not ready yet.',
  });
}

export type BrowserStackNetworkLogsResult = {
  /** REST URL the HAR was read from. */
  url: string;
  /** Parsed HAR document (`{ log: { entries: [...] } }`). */
  har: unknown;
  /** Count of `log.entries`, or 0 when the HAR carries none. */
  entryCount: number;
};

/**
 * BrowserStack finalises the session HAR some time after the session ends. Until it does, the
 * endpoint answers `200` with an empty `text/plain` body rather than a 404 — a pending state that no
 * status code distinguishes from "networkLogs was never enabled". The fetch polls before deciding,
 * and the terminal error names both causes instead of asserting the capability was off.
 */
const NETWORK_LOGS_FINALISE_TIMEOUT_MS = 90_000;
const NETWORK_LOGS_POLL_INTERVAL_MS = 3_000;

/**
 * Fetches the session network-log HAR from BrowserStack App Automate.
 *
 * Polls while the provider reports 404, which covers the post-session finalisation window. Any
 * other status is a lookup failure and fails immediately.
 */
export async function fetchBrowserStackNetworkLogs(
  sessionId: string,
  options: BrowserStackSessionDetailsOptions,
): Promise<BrowserStackNetworkLogsResult> {
  const buildId = await requireBrowserStackBuildId(sessionId, options);
  const url = browserStackNetworkLogsUrl(buildId, sessionId);
  const har = await pollBrowserStackNetworkLogs(url, sessionId, options);
  return { url, har, entryCount: readHarEntryCount(har) ?? 0 };
}

async function requireBrowserStackBuildId(
  sessionId: string,
  options: BrowserStackSessionDetailsOptions,
): Promise<string> {
  const details = await fetchBrowserStackSessionDetails(sessionId, options);
  const buildId = details.build_hashed_id;
  if (typeof buildId !== 'string' || buildId.length === 0) {
    throw new AppError(
      'COMMAND_FAILED',
      'BrowserStack session details named no build, so the network-log URL cannot be built.',
      { providerSessionId: sessionId },
    );
  }
  return buildId;
}

/**
 * Polls until the provider serves a parseable HAR.
 *
 * While BrowserStack is still finalising, the endpoint answers `200` with an empty `text/plain`
 * body — not a 404, and not a HAR. Both that and a 404 are treated as "not yet"; any other status
 * is a lookup failure and fails on the first response.
 */
async function pollBrowserStackNetworkLogs(
  url: string,
  sessionId: string,
  options: BrowserStackSessionDetailsOptions,
): Promise<unknown> {
  const interval = options.networkLogsPollIntervalMs ?? NETWORK_LOGS_POLL_INTERVAL_MS;
  const deadline = Date.now() + (options.networkLogsTimeoutMs ?? NETWORK_LOGS_FINALISE_TIMEOUT_MS);
  for (;;) {
    const response = await fetch(new URL(url), {
      redirect: 'error',
      headers: {
        'x-agent-device-client': 'agent-device-cli',
        'x-agent-device-version': options.clientVersion,
        Authorization: `Basic ${Buffer.from(options.username + ':' + options.accessKey).toString('base64')}`,
      },
    });
    if (!response.ok && response.status !== 404) {
      throw new AppError('COMMAND_FAILED', 'BrowserStack network-log HAR lookup failed.', {
        status: response.status,
        providerSessionId: sessionId,
      });
    }
    const har = response.ok
      ? ((await response.json().catch(() => undefined)) as unknown)
      : undefined;
    if (readHarEntryCount(har) !== undefined) return har;
    if (Date.now() >= deadline) throw networkLogsNotFinalisedError(sessionId);
    await setTimeout(interval);
  }
}

/** Names both causes: neither the status nor the empty body can tell them apart. */
function networkLogsNotFinalisedError(sessionId: string): AppError {
  return new AppError('COMMAND_FAILED', 'BrowserStack served no network-log HAR for the session.', {
    hint: 'Either networkLogs was not enabled — reconnect with connect browserstack --provider-network-logs — or the HAR has not finalised yet, so retry the export.',
    providerSessionId: sessionId,
  });
}

/** Returns the HAR entry count, or undefined when the body is not a HAR document. */
function readHarEntryCount(har: unknown): number | undefined {
  if (!har || typeof har !== 'object') return undefined;
  const log = (har as { log?: unknown }).log;
  if (!log || typeof log !== 'object') return undefined;
  const entries = (log as { entries?: unknown }).entries;
  return Array.isArray(entries) ? entries.length : undefined;
}

export type BrowserStackUploadOptions = {
  clientVersion: string;
  env: Readonly<EnvMap>;
  username: string;
  accessKey: string;
  endpoint?: string | URL;
};

export async function uploadBrowserStackApp(
  appPath: string,
  options: BrowserStackUploadOptions,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  return await postHubAppUpload(
    await appFileUploadForm(appPath, 'file', {
      provider: PROVIDER,
      service: 'BrowserStack',
    }),
    {
      service: 'BrowserStack',
      endpoint: options.endpoint ?? BROWSERSTACK_APP_UPLOAD_ENDPOINT,
      clientVersion: options.clientVersion,
      env: options.env,
      auth: options,
      readAppReference: readBrowserStackAppUrl,
    },
    signal,
  );
}

export function createBrowserStackUploadApp(
  options: Required<BrowserStackUploadOptions>,
): CloudWebDriverUploadApp {
  return createHubUploadApp(
    async (appPath, signal) => await uploadBrowserStackApp(appPath, options, signal),
  );
}

/**
 * The canonical `bs://` reference for `app`, or undefined when `app` does not use the scheme. A
 * `bs://` value outside the id grammar is `INVALID_ARGS`, worded the same on every path.
 */
export function parseBrowserStackAppReference(app: string): string | undefined {
  const reference = canonicalBrowserStackAppReference(app);
  if (reference === undefined || isBrowserStackAppReference(reference)) return reference;
  throw new AppError('INVALID_ARGS', `BrowserStack --provider-app ${app} is not a bs:// app id.`, {
    providerApp: app,
    hint: 'Pass <bs://app-id-or-local-path>.',
  });
}

/** The hub fetches a public URL itself, so only a local path is uploaded. */
export async function resolveBrowserStackAppReference(
  app: string,
  options: BrowserStackUploadOptions & { cwd?: string; signal?: AbortSignal },
): Promise<string> {
  return await resolveHubAppReference({
    service: 'BrowserStack',
    app,
    cwd: options.cwd,
    referenceLabel: 'a bs:// app id',
    parseReference: parseBrowserStackAppReference,
    uploadFile: async (appPath, signal) => await uploadBrowserStackApp(appPath, options, signal),
    signal: options.signal,
  });
}

/**
 * Builds the W3C `alwaysMatch` capabilities for a BrowserStack App Automate session.
 *
 * Every key is either W3C-standard (`platformName`), `appium:`-prefixed, or inside
 * `bstack:options`. The legacy JSON Wire keys (`device`, `os_version`, `app`, `project`, `build`,
 * `name`) must not appear: when the hub sees any of them it treats the whole request as a legacy
 * session and reads the labels from the legacy top-level keys instead of `bstack:options`, so the
 * project/build/session names are silently dropped and the session lands in "Untitled Project".
 */
export function buildBrowserStackCapabilities(
  options: BrowserStackCapabilitiesOptions,
): Record<string, unknown> {
  const { 'bstack:options': configuredBstackOptions, ...configured } = options.configured ?? {};
  return {
    'appium:deviceName': options.deviceName,
    'appium:platformVersion': options.osVersion,
    ...(options.app ? { 'appium:app': options.app } : {}),
    ...configured,
    // Merged per key, never assigned: `configured` carrying its own `bstack:options` used to
    // replace the whole object and silently drop the session/build labels below.
    'bstack:options': {
      ...(options.projectName ? { projectName: options.projectName } : {}),
      buildName: options.buildName,
      sessionName: options.sessionName,
      ...(options.deviceFeatures ?? {}),
      ...asRecord(configuredBstackOptions),
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function fetchBrowserStackSessionDetails(
  sessionId: string,
  options: BrowserStackSessionDetailsOptions,
): Promise<Record<string, unknown>> {
  const endpoint = appendUrlPath(
    await admitCredentialedEndpoint(
      options.endpoint ?? BROWSERSTACK_SESSION_DETAILS_ENDPOINT,
      options.env,
    ),
    `${sessionId}.json`,
  );
  const json = await fetchProviderSessionDetails(endpoint, {
    clientVersion: options.clientVersion,
    env: options.env,
    auth: options,
    service: 'BrowserStack',
  });
  return asRecord(json.automation_session ?? json);
}

function mapBrowserStackArtifacts(
  provider: string,
  providerSessionId: string,
  details: Record<string, unknown>,
): CloudArtifact[] {
  return [
    urlArtifactFromDetails(
      provider,
      providerSessionId,
      details,
      'video_url',
      'video',
      'Session video',
    ),
    urlArtifactFromDetails(
      provider,
      providerSessionId,
      details,
      'appium_logs_url',
      'appium-log',
      'Appium logs',
    ),
    urlArtifactFromDetails(
      provider,
      providerSessionId,
      details,
      'device_logs_url',
      'device-log',
      'Device logs',
    ),
    urlArtifactFromDetails(
      provider,
      providerSessionId,
      details,
      'browser_url',
      'provider-session',
      'BrowserStack dashboard',
    ),
    urlArtifactFromDetails(
      provider,
      providerSessionId,
      details,
      'public_url',
      'provider-session',
      'Public session link',
    ),
    typeof details.build_hashed_id === 'string' && details.build_hashed_id
      ? {
          provider,
          providerSessionId,
          kind: 'raw',
          name: 'Network logs (HAR)',
          url: browserStackNetworkLogsUrl(details.build_hashed_id, providerSessionId),
          contentType: 'application/json',
          extension: 'har',
          availability: 'pending',
          metadata: {
            format: 'har',
            requiresAuth: true,
            exportCommand: 'agent-device network export --out <path>',
          },
        }
      : undefined,
  ].filter((artifact): artifact is CloudArtifact => artifact !== undefined);
}

/**
 * Builds the App Automate networklogs REST URL for a session.
 *
 * Build-scoped on the `api` host: `<builds>/<buildId>/sessions/<sessionId>/networklogs`.
 */
export function browserStackNetworkLogsUrl(
  buildId: string,
  sessionId: string,
  endpoint: string | URL = BROWSERSTACK_BUILDS_ENDPOINT,
): string {
  return `${String(endpoint).replace(/\/$/, '')}/${encodeURIComponent(buildId)}/sessions/${encodeURIComponent(sessionId)}/${BROWSERSTACK_NETWORK_LOGS_PATH_SUFFIX}`;
}

function readBrowserStackAppUrl(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const appUrl = (value as { app_url?: unknown }).app_url;
  return typeof appUrl === 'string' ? appUrl : undefined;
}
