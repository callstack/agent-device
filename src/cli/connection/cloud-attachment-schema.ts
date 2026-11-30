import { parseCloudEndpoint } from '../cloud-origin.ts';
import { asCloudRecord, isCloudText } from '../cloud-response.ts';

export type CloudAttachment =
  | {
      kind: 'agent-device-daemon';
      daemonBaseUrl: string;
      daemonAuthToken: string;
      /** `proxy-front`: the daemon is a proxy front that requires a lease before commands. */
      leasing?: 'proxy-front';
    }
  | { kind: 'limrun'; platform: 'ios'; apiUrl: string; token: string }
  | { kind: 'limrun'; platform: 'android'; apiUrl: string; token: string; adbWebSocketUrl: string }
  | {
      kind: 'adc';
      platform: 'android';
      target: 'mobile' | 'tv';
      apiUrl: string;
      token: string;
      adbWebSocketUrl: string;
    };

/** An attachment that a local provider plugin serves, rather than a hosted daemon. */
export type PluginCloudAttachment = Exclude<CloudAttachment, { kind: 'agent-device-daemon' }>;

export function parseCloudAttachment(
  value: unknown,
  transport?: unknown,
): CloudAttachment | undefined {
  const entry = asCloudRecord(value);
  const kind = transport ?? entry?.kind;
  if (kind === 'agent-device-daemon') return parseDaemonAttachment(entry);
  if (kind === 'limrun') return parseLimrunAttachment(entry);
  if (kind === 'adc') return parseAdcAttachment(entry);
}

function parseLimrunAttachment(
  entry: Record<string, unknown> | undefined,
): Extract<CloudAttachment, { kind: 'limrun' }> | undefined {
  const access = readInstanceAccess(entry);
  if (!access) return;
  const kind = 'limrun';
  const { platform } = entry ?? {};
  if (platform === 'ios') return { kind, ...access, platform };
  const adbWebSocketUrl = readAdbWebSocketUrl(entry, access.apiUrl);
  if (platform === 'android' && adbWebSocketUrl)
    return { kind, ...access, platform, adbWebSocketUrl };
}

function parseAdcAttachment(
  entry: Record<string, unknown> | undefined,
): Extract<CloudAttachment, { kind: 'adc' }> | undefined {
  const access = readInstanceAccess(entry);
  if (!access) return;
  const { platform, target } = entry ?? {};
  const adbWebSocketUrl = readAdbWebSocketUrl(entry, access.apiUrl);
  if (platform !== 'android' || (target !== 'mobile' && target !== 'tv') || !adbWebSocketUrl)
    return;
  return { kind: 'adc', ...access, platform, target, adbWebSocketUrl };
}

function readInstanceAccess(
  entry: Record<string, unknown> | undefined,
): { apiUrl: string; token: string } | undefined {
  const apiUrl = entry?.apiUrl;
  const token = readScopedToken(entry, true);
  if (isCredentialEndpoint(apiUrl) && token) return { apiUrl, token };
}

function readAdbWebSocketUrl(
  entry: Record<string, unknown> | undefined,
  apiUrl: string,
): string | undefined {
  const url = entry?.adbWebSocketUrl;
  if (typeof url === 'string' && matchesAdbAudience(apiUrl, url)) return url;
}

function matchesAdbAudience(apiUrl: string, adbWebSocketUrl: string): boolean {
  const adb = parseCloudEndpoint(adbWebSocketUrl, 'wss:', 'ws:');
  if (!adb) return false;
  adb.protocol = adb.protocol === 'wss:' ? 'https:' : 'http:';
  return adb.origin === new URL(apiUrl).origin;
}

function parseDaemonAttachment(
  entry: Record<string, unknown> | undefined,
): Extract<CloudAttachment, { kind: 'agent-device-daemon' }> | undefined {
  const { daemonBaseUrl, leasing } = entry ?? {};
  const daemonAuthToken = readScopedToken(entry, false);
  if (leasing !== undefined && leasing !== 'proxy-front') return undefined;
  if (isCredentialEndpoint(daemonBaseUrl) && daemonAuthToken) {
    return {
      kind: 'agent-device-daemon' as const,
      daemonBaseUrl,
      daemonAuthToken,
      ...(leasing === 'proxy-front' ? { leasing } : {}),
    };
  }
  return undefined;
}

export function readScopedToken(value: unknown, pluginServed: boolean): string | undefined {
  const attachment = asCloudRecord(value);
  const token = pluginServed ? attachment?.token : attachment?.daemonAuthToken;
  return isCloudText(token) ? token.trim() : undefined;
}

export function isCredentialEndpoint(value: unknown): value is string {
  return typeof value === 'string' && !!parseCloudEndpoint(value, 'https:', 'http:');
}
