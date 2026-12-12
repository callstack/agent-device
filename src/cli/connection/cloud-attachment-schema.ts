import type { AttachmentInput, AttachmentJson } from '@agent-device/contracts/hosted-attachment';
import { isCanonicalPackageName } from '@agent-device/contracts/hosted-attachment';
import { DEVICE_TARGETS, type DeviceTarget } from '@agent-device/kernel/device';
import { parseCloudEndpoint } from '../cloud-origin.ts';
import {
  asCloudRecord,
  canonicalCloudTimestamp,
  cloudUrlContainsCredential,
  containsCloudCredential,
  isCloudText,
} from '../cloud-response.ts';

type DaemonCloudAttachment = {
  kind: 'agent-device-daemon';
  daemonBaseUrl: string;
  daemonAuthToken: string;
  /** `proxy-front`: the daemon is a proxy front that requires a lease before commands. */
  leasing?: 'proxy-front';
  /** The device target the attachment serves. A connection binds `mobile` when it is absent. */
  target?: DeviceTarget;
};

/** An attachment that an installed provider plugin drives, rather than a remote daemon. */
export type PluginCloudAttachment = {
  kind: 'plugin';
  /** The npm package name of the installed plugin that drives the session. */
  plugin: string;
  token: string;
  expiresAt: string;
  /** The service route for this booking: `/v1/sessions/<id>/<segment>...` on the cloud origin. */
  proxyPath?: string;
  data: { [key: string]: AttachmentJson };
};

export type CloudAttachment = DaemonCloudAttachment | PluginCloudAttachment;

/**
 * One installed package the client can drive. `mode: 'direct'` asks for the attachment that sends
 * the package's calls straight to its vendor; the service may still answer with a route attachment.
 */
export type PluginCloudAccept = { kind: 'plugin'; plugin: string; mode?: 'direct' };

/** One attachment form the client can drive, as the create request offers it. */
export type CloudAccept = 'agent-device-daemon' | PluginCloudAccept;

const MAX_ATTACHMENT_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_URL_BYTES = 2 * 1024;
const MAX_JSON_DEPTH = 16;

export function parseCloudAttachment(
  value: unknown,
  transport?: unknown,
): CloudAttachment | undefined {
  const entry = asCloudRecord(value);
  const kind = transport ?? entry?.kind;
  if (entry?.kind !== undefined && entry.kind !== kind) return undefined;
  if (kind === 'agent-device-daemon') return parseDaemonAttachment(entry);
  if (kind === 'plugin') return parsePluginAttachment(entry);
}

function parsePluginAttachment(
  entry: Record<string, unknown> | undefined,
): PluginCloudAttachment | undefined {
  const { plugin, expiresAt, proxyPath, data } = entry ?? {};
  const token = readScopedToken(entry, true);
  const expiry = canonicalCloudTimestamp(expiresAt);
  if (
    !isCanonicalPackageName(plugin) ||
    !token ||
    utf8Length(token) > MAX_TOKEN_BYTES ||
    !expiry ||
    (proxyPath !== undefined &&
      (typeof proxyPath !== 'string' || proxyPath.length > MAX_URL_BYTES)) ||
    !isJsonObject(data, 1) ||
    utf8Length(JSON.stringify(entry)) > MAX_ATTACHMENT_BYTES
  )
    return undefined;
  return {
    kind: 'plugin',
    plugin,
    token,
    expiresAt: expiry,
    ...(proxyPath === undefined ? {} : { proxyPath }),
    data,
  };
}

function isJsonObject(value: unknown, depth: number): value is Record<string, AttachmentJson> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every((item) => isJson(item, depth + 1))
  );
}

function isJson(value: unknown, depth: number): value is AttachmentJson {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  return isJsonObject(value, depth);
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * The service route of a booking, checked on the raw path before any URL normalization: exactly
 * `/v1/sessions/<id>/` and one or more ASCII letter, digit, underscore or hyphen segments. The URL is
 * then built on the pinned cloud origin and checked again.
 */
function resolveProxyBaseUrl(
  proxyPath: string,
  sessionId: string,
  cloudBaseUrl: string,
): string | undefined {
  const prefix = `/v1/sessions/${sessionId}/`;
  if (!proxyPath.startsWith(prefix)) return undefined;
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(proxyPath.slice(prefix.length))) return;
  const origin = parseCloudEndpoint(cloudBaseUrl, 'https:', 'http:');
  if (!origin) return undefined;
  const url = new URL(proxyPath, origin.origin);
  if (url.origin !== origin.origin || url.pathname !== proxyPath || url.search || url.hash) return;
  return url.href;
}

/**
 * Whether an attachment repeats a credential, or carries its own scoped token anywhere but in
 * `token`. Every string in the attachment counts, also in URL-encoded form.
 */
export function exposesAttachmentCredential(
  attachment: CloudAttachment,
  credentials: readonly string[],
): boolean {
  const { token, rest } =
    attachment.kind === 'agent-device-daemon'
      ? (({ daemonAuthToken, ...others }) => ({ token: daemonAuthToken, rest: others }))(attachment)
      : (({ token: scoped, ...others }) => ({ token: scoped, rest: others }))(attachment);
  const forbidden = [...credentials, token];
  return (
    containsCloudCredential(token, credentials) ||
    collectStrings(rest).some(
      (value) =>
        containsCloudCredential(value, forbidden) || cloudUrlContainsCredential(value, forbidden),
    )
  );
}

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([key, item]) => [key, ...collectStrings(item)]);
  return [];
}

/** The input a plugin receives for a validated attachment of one booking. */
export function attachmentInput(
  attachment: PluginCloudAttachment,
  booking: { id: string; platform: 'ios' | 'android'; baseUrl: string },
): AttachmentInput | undefined {
  const proxyBaseUrl =
    attachment.proxyPath === undefined
      ? undefined
      : resolveProxyBaseUrl(attachment.proxyPath, booking.id, booking.baseUrl);
  if (attachment.proxyPath !== undefined && !proxyBaseUrl) return undefined;
  return {
    sessionId: booking.id,
    platform: booking.platform,
    expiresAt: attachment.expiresAt,
    token: attachment.token,
    ...(proxyBaseUrl ? { proxyBaseUrl } : {}),
    data: attachment.data,
  };
}

/**
 * A plugin credential that outlives its booking ends at the booking deadline, since no command
 * reaches the session after it. A direct attachment may name a time a few minutes past the deadline.
 */
export function endAttachmentByDeadline(
  attachment: CloudAttachment | undefined,
  deadlineAt: string | undefined,
): CloudAttachment | undefined {
  if (attachment?.kind !== 'plugin' || deadlineAt === undefined) return attachment;
  return Date.parse(attachment.expiresAt) > Date.parse(deadlineAt)
    ? { ...attachment, expiresAt: deadlineAt }
    : attachment;
}

/**
 * Whether a plugin attachment is usable for its booking now: a pinned service route, if any, and an
 * expiry in the future but no later than the booking deadline.
 */
export function isUsablePluginAttachment(
  attachment: PluginCloudAttachment,
  booking: { id: string; platform: 'ios' | 'android'; baseUrl: string; deadlineAt: string },
  now = Date.now(),
): boolean {
  const expiresAt = Date.parse(attachment.expiresAt);
  return (
    expiresAt > now &&
    expiresAt <= Date.parse(booking.deadlineAt) &&
    attachmentInput(attachment, booking) !== undefined
  );
}

function parseDaemonAttachment(
  entry: Record<string, unknown> | undefined,
): DaemonCloudAttachment | undefined {
  const { daemonBaseUrl, leasing, target } = entry ?? {};
  const daemonAuthToken = readScopedToken(entry, false);
  if (leasing !== undefined && leasing !== 'proxy-front') return undefined;
  if (target !== undefined && !isDeviceTarget(target)) return undefined;
  if (isCredentialEndpoint(daemonBaseUrl) && daemonAuthToken) {
    return {
      kind: 'agent-device-daemon' as const,
      daemonBaseUrl,
      daemonAuthToken,
      ...(leasing === 'proxy-front' ? { leasing } : {}),
      ...(target === undefined ? {} : { target }),
    };
  }
  return undefined;
}

function isDeviceTarget(value: unknown): value is DeviceTarget {
  return DEVICE_TARGETS.some((target) => target === value);
}

export function readScopedToken(value: unknown, pluginServed: boolean): string | undefined {
  const attachment = asCloudRecord(value);
  const token = pluginServed ? attachment?.token : attachment?.daemonAuthToken;
  return isCloudText(token) ? token.trim() : undefined;
}

export function isCredentialEndpoint(value: unknown): value is string {
  return typeof value === 'string' && !!parseCloudEndpoint(value, 'https:', 'http:');
}
