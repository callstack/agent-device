import type { NetworkEntry } from '@agent-device/contracts/observability';
import {
  parseEmbeddedNetworkJson,
  parseNetworkStatusCode,
  parseNetworkTimestamp,
} from './network-traffic-value.ts';

const NEARBY_LINE_RADIUS = 5;
const PACKET_SCAN_RADIUS = 12;

// Adjacent requests share up to ten lines. Keep only one neighborhood of decoded
// records per scan, including misses, so large bodies leave as the scan advances.
export function createAndroidJsonReader() {
  const size = 2 * NEARBY_LINE_RADIUS + 1;
  const slots: { index: number; value: ReturnType<typeof parseEmbeddedNetworkJson> }[] = [];
  return (line: string, index: number) => {
    if (!line.includes('{')) return null;
    const slot = index % size;
    const cached = slots[slot];
    if (cached?.index === index) return cached.value;
    const value = parseEmbeddedNetworkJson(line);
    slots[slot] = { index, value };
    return value;
  };
}

export function enrichNetworkEntryFromAndroidLines(
  result: NetworkEntry,
  lines: readonly string[],
  lineIndex: number,
  readUrl: (line: string, index: number) => string | undefined,
): void {
  const nearby: string[] = [];
  if (!result.packetId) {
    const end = Math.min(lines.length, lineIndex + NEARBY_LINE_RADIUS + 1);
    for (let i = Math.max(0, lineIndex - NEARBY_LINE_RADIUS); i < end; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const url = readUrl(line, i);
      if (url === undefined || url === result.url) nearby.push(line);
    }
  }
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

function collectNearbyLines(lines: readonly string[], index: number, radius: number): string[] {
  return lines
    .slice(Math.max(0, index - radius), Math.min(lines.length, index + radius + 1))
    .map((line) => line.trim())
    .filter(Boolean);
}
