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
  if (kind === 'adc') return parseAdcAttachment(entry);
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

const adcLeaseSocket =
  /^wss:\/\/api\.agentdevicecloud\.xyz\/v2\/leases\/[\da-fA-F]{8}-[\da-fA-F]{4}-4[\da-fA-F]{3}-[89aAbB][\da-fA-F]{3}-[\da-fA-F]{12}\/adb$/;

function parseAdcAttachment(
  entry: Record<string, unknown> | undefined,
): Extract<CloudAttachment, { kind: 'adc' }> | undefined {
  if (entry?.kind !== 'adc') return;
  const { apiUrl, adbWebSocketUrl, platform, target, token } = entry;
  if (platform !== 'android' || (target !== 'mobile' && target !== 'tv')) return;
  if (
    apiUrl !== 'https://api.agentdevicecloud.xyz' ||
    typeof adbWebSocketUrl !== 'string' ||
    !adcLeaseSocket.test(adbWebSocketUrl)
  )
    return;
  if (typeof token !== 'string' || !/^adc_lease\.adb\.[\w-]+$/.test(token)) return;
  return { kind: 'adc', apiUrl, adbWebSocketUrl, platform, target, token };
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
