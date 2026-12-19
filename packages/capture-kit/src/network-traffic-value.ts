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

/** A raw-line field value with the span it occupies in the line. */
export type NetworkFieldSpan = Readonly<{ start: number; end: number; value: string }>;

/**
 * One quoted string token of a JSON span: the token's text as JSON decoding yields it, where
 * each decoded character starts and ends in the span, and the key whose object holds the value —
 * the scan's last key before the token. Only value tokens are returned; a string whose next
 * significant character is `:` names a field.
 */
export type JsonStringToken = Readonly<{
  value: string;
  starts: readonly number[];
  ends: readonly number[];
  key: string | undefined;
}>;

/**
 * Every value string token in a JSON span, scanned in one pass. The span must already be
 * validated by JSON.parse, so its escapes are well-formed: each escape decodes to one character
 * over its source width, and `\uXXXX` yields the character JSON decoding yields. Keys are
 * scanned but not returned; the offsets place every decoded character on the token's own source
 * characters, so a rule that matches the decoded value masks exactly the characters that spell it.
 */
export function scanJsonStringTokens(span: string): readonly JsonStringToken[] {
  const tokens: JsonStringToken[] = [];
  let cursor = 0;
  let lastKey: string | undefined;
  while (cursor < span.length) {
    const open = span.indexOf('"', cursor);
    if (open < 0) break;
    cursor = open + 1;
    let value = '';
    const starts: number[] = [];
    const ends: number[] = [];
    while (cursor < span.length && span[cursor] !== '"') {
      const char = span[cursor] ?? '';
      if (char !== '\\') {
        value += char;
        starts.push(cursor);
        ends.push(cursor + 1);
        cursor += 1;
        continue;
      }
      const escape = jsonEscape(span, cursor);
      value += escape.value;
      starts.push(cursor);
      ends.push(cursor + escape.width);
      cursor += escape.width;
    }
    // A string whose next significant character is `:` names a field; everything else is a value.
    let after = cursor + 1;
    while (after < span.length && isJsonSpace(span[after] ?? '')) after += 1;
    if (span[after] === ':') {
      lastKey = value;
    } else {
      tokens.push({ value, starts, ends, key: lastKey });
    }
    cursor += 1;
  }
  return tokens;
}

function isJsonSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

/** The character one JSON escape spells and the source width it covers. */
function jsonEscape(span: string, at: number): Readonly<{ value: string; width: number }> {
  const marker = span[at + 1] ?? '';
  switch (marker) {
    case '"':
    case '\\':
    case '/':
      return { value: marker, width: 2 };
    case 'b':
      return { value: '\b', width: 2 };
    case 'f':
      return { value: '\f', width: 2 };
    case 'n':
      return { value: '\n', width: 2 };
    case 'r':
      return { value: '\r', width: 2 };
    case 't':
      return { value: '\t', width: 2 };
    case 'u': {
      const hex = span.slice(at + 2, at + 6);
      const code = Number.parseInt(hex, 16);
      if (/^[0-9a-f]{4}$/i.test(hex) && Number.isInteger(code)) {
        return { value: String.fromCharCode(code), width: 6 };
      }
      break;
    }
    default:
      break;
  }
  // A validated span holds no other escape; spell the marker literally rather than lose the width.
  return { value: marker, width: 2 };
}

/** The raw-line header reader's pattern. The `d` flag carries the group's indices. */
const NETWORK_HEADERS_FIELD_PATTERN = /\bheaders?["'=: ]+(\{.*\})/di;

/** The group's span in the line, as the readers would trim it; undefined when it holds no text. */
export function groupSpan(
  match: RegExpExecArray | null,
  group: number,
): NetworkFieldSpan | undefined {
  const indices = (
    match as (RegExpExecArray & { indices?: readonly (readonly [number, number])[] }) | null
  )?.indices?.[group];
  if (!match || !indices || !match[group]) return undefined;
  const value = match[group];
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const start = indices[0] + (value.length - value.trimStart().length);
  return { start, end: start + trimmed.length, value: trimmed };
}

/**
 * The raw-line body value a reader would show for one key, with its span in the line. The body
 * pattern is built per key because the key is log text, not pattern syntax.
 */
export function findNetworkBodySpan(line: string, key: string): NetworkFieldSpan | undefined {
  const escaped = key.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const match = new RegExp(`\\b${escaped}["'=: ]+(.+)$`, 'id').exec(line);
  return groupSpan(match, 1);
}

/** The raw-line header value a reader would show, with its span in the line. */
export function findNetworkHeadersSpan(line: string): NetworkFieldSpan | undefined {
  return groupSpan(NETWORK_HEADERS_FIELD_PATTERN.exec(line), 1);
}

export function readNetworkHeaders(
  line: string,
  json: Record<string, unknown> | null,
): string | undefined {
  const value = json?.headers ?? json?.requestHeaders ?? json?.responseHeaders;
  return value === undefined ? findNetworkHeadersSpan(line)?.value : stringifyNetworkValue(value);
}

export function readNetworkBody(
  line: string,
  json: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (json?.[key] !== undefined) return stringifyNetworkValue(json[key]);
    const span = findNetworkBodySpan(line, key);
    if (span) return span.value;
  }
  return undefined;
}

function stringifyNetworkValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    // A value too deep to serialize fails the field closed: no serialized fallback stands in
    // for a record the rules already read.
    return undefined;
  }
}
