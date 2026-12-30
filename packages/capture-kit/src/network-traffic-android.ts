import type { NetworkEntry } from '@agent-device/contracts/observability';
import { parseNetworkStatusCode, parseNetworkTimestamp } from './network-traffic-value.ts';

const NEARBY_LINE_RADIUS = 5;
const PACKET_SCAN_RADIUS = 12;
const NON_ENTRY_PREFIX = /\b(?:headers?|body|payload|requestBody|responseBody)["'=: ]+/i;
const EXPLICIT_URL_PREFIX = /\b(?:url|requestUrl|request|response)["'=: ]+https?:\/\//i;

export type AndroidRequestCandidate = Readonly<{
  text: string;
  hasJson: boolean;
  url: string;
  method: Readonly<{ value?: string; explicit: boolean }>;
  status?: number;
}>;

export function splitAndroidEntryPrefix(
  line: string,
  maybeJson: Record<string, unknown> | null,
): Readonly<{ text: string; json: Record<string, unknown> | null }> {
  const raw = maybeJson ? line.slice(0, line.indexOf('{')) : line;
  const cut = raw.search(NON_ENTRY_PREFIX);
  return cut >= 0 ? { text: raw.slice(0, cut), json: null } : { text: raw, json: maybeJson };
}

export function enrichNetworkEntryFromAndroidLines(
  result: NetworkEntry,
  lines: readonly string[],
  lineIndex: number,
  parseCandidate?: (line: string) => AndroidRequestCandidate | null,
): void {
  const isDifferentRequest = parseCandidate
    ? (line: string, forward: boolean): boolean => {
        const candidate = parseCandidate(line);
        return candidate !== null && isDifferentAndroidCandidate(result, candidate, forward);
      }
    : undefined;
  const nearby = collectNearbyLines(lines, lineIndex, NEARBY_LINE_RADIUS, isDifferentRequest);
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
      .map(parseNetworkStatusCode)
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

function isDifferentAndroidCandidate(
  current: NetworkEntry,
  candidate: AndroidRequestCandidate,
  forward: boolean,
): boolean {
  if (!candidate.hasJson && !candidate.method.explicit && candidate.status === undefined) {
    if (!EXPLICIT_URL_PREFIX.test(candidate.text)) return false;
  }
  return !(
    forward &&
    current.status === undefined &&
    candidate.status !== undefined &&
    candidate.url === current.url &&
    (candidate.method.value === undefined ||
      current.method === undefined ||
      candidate.method.value === current.method)
  );
}

function collectNearbyLines(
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
