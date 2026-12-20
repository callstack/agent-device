export function parseNetworkStatusCode(line: string): number | null {
  for (const pattern of [
    /\bstatus(?:Code)?["'=: ]+([1-5]\d{2})\b/i,
    /\bresponse(?:\s+code)?["'=: ]+([1-5]\d{2})\b/i,
    /\bHTTP\/[0-9.]+\s+([1-5]\d{2})\b/i,
  ]) {
    const match = pattern.exec(line);
    if (!match) continue;
    const value = Number.parseInt(match[1] ?? '', 10);
    if (Number.isInteger(value)) return value;
  }
  return null;
}

export function parseNetworkTimestamp(line: string): string | undefined {
  return (
    /\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z)?\b/.exec(line)?.[0] ??
    /\b\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\b/.exec(line)?.[0]
  );
}

export function parseEmbeddedNetworkJson(line: string): Record<string, unknown> | null {
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(line.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function readNetworkJsonString(
  value: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const next = value?.[key];
    if (typeof next === 'string' && next.trim()) return next.trim();
  }
  return undefined;
}

export function readNetworkJsonNumber(
  value: Record<string, unknown> | null,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const next = value?.[key];
    if (typeof next === 'number' && Number.isInteger(next)) return next;
    if (typeof next === 'string' && /^\d{3}$/.test(next.trim())) {
      return Number.parseInt(next, 10);
    }
  }
  return null;
}

/**
 * The headers the reader shows, beside the structured value it selected: the first key holding
 * a value, or the inline raw-field match. The selection drives the leaf walk — an inline match
 * holds no structured value, so there is nothing to walk.
 */
export function readNetworkHeaders(
  line: string,
  json: Record<string, unknown> | null,
): Readonly<{ text: string; selected: unknown }> | undefined {
  for (const key of ['headers', 'requestHeaders', 'responseHeaders']) {
    const value = json?.[key];
    if (value !== undefined && value !== null) {
      return { text: stringifyNetworkValue(value), selected: value };
    }
  }
  const inline = /\bheaders?["'=: ]+(\{.*\})/i.exec(line)?.[1]?.trim();
  return inline === undefined ? undefined : { text: inline, selected: undefined };
}

/**
 * The body the reader shows, beside the structured value it selected: the first held JSON key,
 * or the inline raw-field match. The selection drives the leaf walk — an inline match holds no
 * structured value, so there is nothing to walk.
 */
export function readNetworkBody(
  line: string,
  json: Record<string, unknown> | null,
  keys: readonly string[],
): Readonly<{ text: string; selected: unknown }> | undefined {
  for (const key of keys) {
    if (json?.[key] !== undefined) {
      return { text: stringifyNetworkValue(json[key]), selected: json[key] };
    }
    const escaped = key.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    const match = new RegExp(`\\b${escaped}["'=: ]+(.+)$`, 'i').exec(line);
    if (match?.[1]) return { text: match[1].trim(), selected: undefined };
  }
  return undefined;
}

function stringifyNetworkValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
