import type { NetworkEntry } from '@agent-device/contracts/observability';
import {
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
  readNetworkJsonNumber,
  readNetworkJsonString,
} from './network-traffic-value.ts';

const NEARBY_LINE_RADIUS = 5;
const PACKET_SCAN_RADIUS = 12;
const NON_ENTRY_FIELD_PREFIX = /\b(?:headers?|requestBody|responseBody|payload)["'=: ]+/i;
const INLINE_METHOD_WITH_URL_REGEX = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b\s+https?:\/\//i;

type AndroidRequestIdentity = Pick<NetworkEntry, 'url' | 'method' | 'status'>;

export function enrichNetworkEntryFromAndroidLines(
  result: NetworkEntry,
  lines: readonly string[],
  lineIndex: number,
  parseIdentity?: (line: string) => AndroidRequestIdentity | null,
): void {
  const nearby = collectNearbyAndroidLines(
    lines,
    lineIndex,
    NEARBY_LINE_RADIUS,
    parseIdentity
      ? (candidate, forward) => isDifferentAndroidRequest(result, candidate, forward, parseIdentity)
      : undefined,
  );
  const packetId =
    result.packetId ??
    nearby
      .map(parseAndroidPacketId)
      .find((value): value is string => typeof value === 'string' && value.length > 0);
  if (packetId) result.packetId = packetId;

  const related = packetId
    ? collectNearbyLines(lines, lineIndex, PACKET_SCAN_RADIUS).filter(
        (line) => parseAndroidPacketId(line) === packetId,
      )
    : nearby;
  result.timestamp ??= related
    .map(parseNetworkTimestamp)
    .find((value): value is string => typeof value === 'string' && value.length > 0);
  result.status ??=
    related
      .map(parseAndroidStatusCode)
      .find((value): value is number => typeof value === 'number') ?? undefined;
  result.durationMs ??=
    related
      .map(parseAndroidDurationMs)
      .find((value): value is number => typeof value === 'number') ?? undefined;
}

export function parseAndroidPacketId(line: string): string | null {
  return /\bpacket id (\d+)\b/i.exec(line)?.[1] ?? null;
}

export function parseAndroidDurationMs(line: string): number | null {
  const match = /\b(?:duration|elapsed request\/response time, ms)[:= ]+(\d+)\b/i.exec(line);
  return match ? Number.parseInt(match[1] ?? '', 10) : null;
}

function isDifferentAndroidRequest(
  result: NetworkEntry,
  line: string,
  forward: boolean,
  parseIdentity: (line: string) => AndroidRequestIdentity | null,
): boolean {
  const other = parseIdentity(line);
  if (!other) return false;
  const explicitStatus = hasExplicitRequestStatus(line, other.status);
  if (
    !hasExplicitRequestMethod(line, other.method) &&
    !explicitStatus &&
    !hasExplicitRequestUrl(line) &&
    NON_ENTRY_FIELD_PREFIX.test(line)
  ) {
    return false;
  }
  return !(
    forward &&
    result.status === undefined &&
    explicitStatus &&
    other.url === result.url &&
    (other.method === undefined || result.method === undefined || other.method === result.method)
  );
}

function hasExplicitRequestMethod(line: string, method: string | undefined): boolean {
  if (method === undefined) return false;
  const maybeJson = parseEmbeddedNetworkJson(line);
  if (maybeJson) {
    const prefix = line.slice(0, line.indexOf('{'));
    if (NON_ENTRY_FIELD_PREFIX.test(prefix)) {
      return false;
    }
    return (
      readNetworkJsonString(maybeJson, ['method', 'httpMethod']) !== undefined ||
      INLINE_METHOD_WITH_URL_REGEX.test(prefix) ||
      /\bmethod["'=: ]+[A-Z]+\b/i.test(prefix)
    );
  }
  return true;
}

function hasExplicitRequestStatus(line: string, status: number | undefined): boolean {
  return status !== undefined && parseAndroidStatusCode(line) !== null;
}

function parseAndroidStatusCode(line: string): number | null {
  const maybeJson = parseEmbeddedNetworkJson(line);
  if (maybeJson) {
    const prefix = line.slice(0, line.indexOf('{'));
    if (NON_ENTRY_FIELD_PREFIX.test(prefix)) {
      return null;
    }
    const jsonStatus = readNetworkJsonNumber(maybeJson, ['status', 'statusCode', 'responseCode']);
    if (jsonStatus !== null && jsonStatus >= 100 && jsonStatus <= 599) {
      return jsonStatus;
    }
    return parseNetworkStatusCode(prefix);
  }
  return parseNetworkStatusCode(line);
}

function hasExplicitRequestUrl(line: string): boolean {
  const maybeJson = parseEmbeddedNetworkJson(line);
  if (maybeJson) {
    const prefix = line.slice(0, line.indexOf('{'));
    if (NON_ENTRY_FIELD_PREFIX.test(prefix)) {
      return false;
    }
    const url = readNetworkJsonString(maybeJson, ['url', 'requestUrl']);
    return url !== undefined && /^https?:\/\//i.test(url);
  }
  return /\b(?:url|requestUrl)["'=: ]+https?:\/\//i.test(line);
}

function collectNearbyAndroidLines(
  lines: readonly string[],
  index: number,
  radius: number,
  isDifferentRequest?: (line: string, forward: boolean) => boolean,
): string[] {
  let start = Math.max(0, index - radius);
  let end = Math.min(lines.length, index + radius + 1);
  if (isDifferentRequest) {
    for (let i = index - 1; i >= start; i -= 1) {
      const line = lines[i]?.trim();
      if (line && isDifferentRequest(line, false)) {
        start = i + 1;
        break;
      }
    }
    for (let i = index + 1; i < end; i += 1) {
      const line = lines[i]?.trim();
      if (line && isDifferentRequest(line, true)) {
        end = i;
        break;
      }
    }
  }
  return lines
    .slice(start, end)
    .map((line) => line.trim())
    .filter(Boolean);
}

function collectNearbyLines(lines: readonly string[], index: number, radius: number): string[] {
  return lines
    .slice(Math.max(0, index - radius), Math.min(lines.length, index + radius + 1))
    .map((line) => line.trim())
    .filter(Boolean);
}
