const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const METHOD_WITH_URL_REGEX = new RegExp(`\\b(${HTTP_METHODS.join('|')})\\b\\s+https?:\\/\\/`, 'i');
const URL_REGEX = /https?:\/\/[^\s"'<>\])]+/i;
// `url: <value>,` is a delimited field, so the separator belongs to the format
// rather than to the URL. A bare URL elsewhere keeps whatever it matched, since
// nothing there establishes that trailing punctuation is not part of the path.
const URL_FIELD = /\burl:\s*(https?:\/\/[^\s,\]]+)/i;

export type ParsedNetworkIdentity = Readonly<{
  method?: string;
  url: string;
  status?: number;
}>;

export function parseNetworkIdentity(
  line: string,
  maybeJson: Record<string, unknown> | null = parseEmbeddedNetworkJson(line),
): ParsedNetworkIdentity | null {
  const method = parseNetworkMethod(line, maybeJson);
  const url = parseNetworkUrl(line, maybeJson);
  if (!url) return null;
  const status = parseNetworkStatus(line, maybeJson);
  if (!hasExplicitNetworkSignal(line, method.explicit, status)) {
    return null;
  }
  return { method: method.value, url, status };
}

function parseNetworkMethod(
  line: string,
  maybeJson: Record<string, unknown> | null,
): Readonly<{ value?: string; explicit: boolean }> {
  const jsonMethod = readNetworkJsonString(maybeJson, ['method', 'httpMethod']);
  const fieldMethod = /\bmethod["'=: ]+([A-Z]+)\b/i.exec(line)?.[1];
  const inlineMethod = METHOD_WITH_URL_REGEX.exec(line)?.[1];
  const value = jsonMethod ?? fieldMethod ?? inlineMethod;
  return { value: value?.toUpperCase(), explicit: Boolean(value) };
}

function parseNetworkUrl(
  line: string,
  maybeJson: Record<string, unknown> | null,
): string | undefined {
  const json = readNetworkJsonString(maybeJson, ['url', 'requestUrl']);
  if (json) return json;
  return URL_FIELD.exec(line)?.[1] ?? URL_REGEX.exec(line)?.[0];
}

function parseNetworkStatus(
  line: string,
  maybeJson: Record<string, unknown> | null,
): number | undefined {
  return (
    readNetworkJsonNumber(maybeJson, ['status', 'statusCode', 'responseCode']) ??
    parseNetworkStatusCode(line) ??
    undefined
  );
}

function hasExplicitNetworkSignal(
  line: string,
  method: boolean,
  status: number | undefined,
): boolean {
  return (
    method ||
    status !== undefined ||
    /\bURL["'=: ]+https?:\/\//i.test(line) ||
    /\bheaders?["'=: ]+/i.test(line) ||
    /\b(?:requestBody|responseBody|payload|request|response)["'=: ]+/i.test(line)
  );
}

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
 * One field the reader shows, beside the structured value it selected: the selection drives the
 * leaf walk — an inline raw-field match holds no structured value, so there is nothing to walk.
 */
export type NetworkFieldRead = Readonly<{ text: string; selected: unknown }>;

/** The headers the reader shows: the first key holding a value, or the inline raw-field match. */
export function readNetworkHeaders(
  line: string,
  json: Record<string, unknown> | null,
): NetworkFieldRead | undefined {
  const selected = json?.headers ?? json?.requestHeaders ?? json?.responseHeaders;
  if (selected !== undefined) {
    return { text: stringifyNetworkValue(selected), selected };
  }
  const inline = /\bheaders?["'=: ]+(\{.*\})/i.exec(line)?.[1]?.trim();
  return inline === undefined ? undefined : { text: inline, selected: undefined };
}

/** The body the reader shows: the first held JSON key, or the inline raw-field match. */
export function readNetworkBody(
  line: string,
  json: Record<string, unknown> | null,
  keys: readonly string[],
): NetworkFieldRead | undefined {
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
