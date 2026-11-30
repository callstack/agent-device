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
  | {
      kind: 'adc';
      platform: 'android';
      target: 'mobile' | 'tv';
      apiUrl: string;
      token: string;
      adbWebSocketUrl: string;
    }
  | { kind: 'limrun'; platform: 'ios'; apiUrl: string; token: string }
  | { kind: 'limrun'; platform: 'android'; apiUrl: string; token: string; adbWebSocketUrl: string };

export function parseCloudAttachment(
  value: unknown,
  transport?: unknown,
): CloudAttachment | undefined {
  const entry = asCloudRecord(value);
  const kind = transport ?? entry?.kind;
  if (kind === 'agent-device-daemon') return parseDaemonAttachment(entry);
  if (kind === 'adc' && entry?.kind === 'adc') {
    const { apiUrl, platform, target, token, adbWebSocketUrl } = entry;
    if (platform !== 'android' || (target !== 'tv' && target !== 'mobile')) return;
    if (apiUrl !== 'https://api.agentdevicecloud.xyz' || typeof adbWebSocketUrl !== 'string')
      return;
    const url = URL.parse(adbWebSocketUrl);
    if (
      !url ||
      url.origin !== 'wss://api.agentdevicecloud.xyz' ||
      url.href !== url.origin + url.pathname
    )
      return;
    if (
      !/^\/v2\/leases\/[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\/adb$/i.test(
        url.pathname,
      )
    )
      return;
    if (typeof token !== 'string' || !/^adc_lease\.adb\.[\w-]+$/.test(token)) return;
    return { kind, platform, target, apiUrl, token, adbWebSocketUrl };
  }
  if (kind !== 'limrun' || !entry) return;
  const { apiUrl, platform, adbWebSocketUrl } = entry;
  const token = readScopedToken(entry, true);
  if (!isCredentialEndpoint(apiUrl) || !token) return;
  if (platform === 'ios') return { kind, apiUrl, token, platform };
  if (
    platform === 'android' &&
    typeof adbWebSocketUrl === 'string' &&
    matchesAdbAudience(apiUrl, adbWebSocketUrl)
  )
    return { kind, apiUrl, token, platform, adbWebSocketUrl };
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

export function readScopedToken(value: unknown, providerToken: boolean): string | undefined {
  const attachment = asCloudRecord(value);
  const token = providerToken ? attachment?.token : attachment?.daemonAuthToken;
  return isCloudText(token) ? token.trim() : undefined;
}

export function isCredentialEndpoint(value: unknown): value is string {
  return typeof value === 'string' && !!parseCloudEndpoint(value, 'https:', 'http:');
}
