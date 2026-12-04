import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const CLOUD_RESPONSE_REASONS = {
  // The cloud API origin answered with a redirect, a web page, a successful response that is not
  // JSON, or a release reply that does not confirm the session ended. The CLI does not retry the
  // request. A 5xx answer is not one of these. Check that AGENT_DEVICE_CLOUD_BASE_URL names the
  // cloud API origin.
  unexpectedAnswer: {
    reason: 'cloud_api_unexpected_answer',
    commands: ['auth', 'connect', 'disconnect'],
  },
} as const satisfies ReasonTable<'cloud sessions'>;

export async function readCloudJsonResponse<T>(
  response: Response,
  options: {
    // The origin that answered. A successful response that is not JSON is reported against it.
    origin: string;
    rejectedMessage: string;
    // Reads a caller's own markers out of a response that is not JSON and answers with its own
    // failure. A rejected HTTP status means nothing until this has run, so a marker the caller
    // classifies outranks the generic status rejection.
    classifyRejectedBody?: (parsed: unknown) => AppError | undefined;
    // Refuses a body larger than this many bytes while it streams, before any of it is parsed.
    maxBytes?: number;
  },
): Promise<T> {
  const text = await readResponseText(response, options.maxBytes, options.rejectedMessage);
  const status = response.status;
  let parsed: unknown = {};
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // Only a body that cannot be read can hold a marker, so a body that is not JSON is read as one
      // that carries none, and the status below still refuses the request.
      if (response.ok || isWebPage(response)) {
        throw unexpectedCloudApiAnswer(options.origin, status);
      }
    }
  }
  if (!response.ok) {
    // A marker the caller recognizes is its answer to this request, so it is read before the status
    // is rejected generically. The failure it raises is the caller's own: it copies only fields the caller validated.
    throw (
      options.classifyRejectedBody?.(parsed) ??
      rejectedCloudRequest(status, options.rejectedMessage)
    );
  }
  return parsed as T;
}

async function readResponseText(
  response: Response,
  maxBytes: number | undefined,
  message: string,
): Promise<string> {
  if (maxBytes === undefined || !response.body) return await response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      // A refusal is classified by its status alone; only a successful answer must be read whole.
      if (!response.ok) return '';
      throw new AppError('COMMAND_FAILED', message, { status: response.status, tooLarge: true });
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** A JSON body read within `maxBytes`, or undefined for a larger, empty, or invalid one. */
export async function readBoundedCloudJson(response: Response, maxBytes: number): Promise<unknown> {
  const text = await readResponseText(response, maxBytes, '').catch(() => '');
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function rejectedCloudRequest(status: number, message: string): AppError {
  const code = status === 401 || status === 403 ? 'UNAUTHORIZED' : 'COMMAND_FAILED';
  return new AppError(code, message, {
    status,
    ...(status === 429 || status >= 500
      ? { retriable: true, hint: 'Retry the request later. Do not sign in again.' }
      : {}),
  });
}

export function asCloudRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isCloudText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const MAX_SERVER_TEXT_LENGTH = 500;
const SERVER_PROSE = new WeakMap<object, { fields: readonly unknown[]; withheld: AppError }>();
// The shortest run of a credential that counts as revealing it.
const CREDENTIAL_RUN_LENGTH = 8;

/**
 * Records the untruncated server fields a failure shows, and the failure to show instead when they
 * reveal a credential. See `withholdRevealingProse`.
 */
export function recordCloudServerProse<T extends object>(
  error: T,
  fields: readonly unknown[],
  withheld: AppError,
): T {
  SERVER_PROSE.set(error, { fields, withheld });
  return error;
}

/** Whether the failure carries recorded server prose. A withheld failure carries none. */
export function showsCloudServerProse(error: object): boolean {
  return SERVER_PROSE.has(error);
}

/**
 * The failure to show: its server prose only when no credential appears in it.
 *
 * Threat model: this stops a cloud from accidentally echoing a credential into terminals and agent
 * transcripts, for example in an error message that quotes the request. A malicious cloud is out of
 * scope, because it already holds the credential and needs no echo to misuse it. So the matcher is
 * deliberately simple: every string the failure shows or was built from is viewed on its own, and the
 * same views of all of them are joined, so a credential split across fields still matches while
 * terminal formatting in one field cannot swallow text in the next. A view that holds a credential
 * literally withholds the prose. Otherwise each view and each credential are reduced to ASCII letters
 * and digits after NFKC, so a credential cut at the display limit or spaced with punctuation or
 * invisible characters still matches. Any run of eight or more normalized characters of the
 * credential's secret part withholds the prose, so a partial echo whose punctuation leaves fewer than
 * eight is shown; that is accepted. The known public type prefix, such as `adc_refresh_`, is not
 * secret, so mentioning it alone never does.
 */
export function withholdRevealingProse(error: AppError, credentials: readonly string[]): AppError {
  const recorded = SERVER_PROSE.get(error);
  if (!recorded) return error;
  const fieldViews = collectStrings([recorded.fields, error.message, error.details]).map(
    proseViews,
  );
  const joinedViews = PROSE_VIEW_KINDS.map((kind) =>
    fieldViews.map((views) => views[kind]).join(''),
  );
  const views = [...new Set([...fieldViews.flat(), ...joinedViews])];
  const texts = views.map(comparable);
  return credentials.some((credential) => {
    if (credential && views.some((view) => view.includes(credential))) return true;
    const secret = comparable(secretPart(credential));
    return texts.some((text) => revealsSecret(text, secret));
  })
    ? recorded.withheld
    : error;
}

// Enough for a value encoded once by the server and again by a proxy or logger in between.
const MAX_PERCENT_DECODE_ROUNDS = 4;
// ANSI CSI and OSC sequences, in their 7-bit and 8-bit forms, and the two-byte escapes.
const TERMINAL_FORMATTING =
  // eslint-disable-next-line no-control-regex
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[@-Z\\-_]/g;

// Each decode round, as sent and with terminal formatting removed.
const PROSE_VIEW_KINDS = Array.from({ length: 2 * (MAX_PERCENT_DECODE_ROUNDS + 1) }, (_, k) => k);

/**
 * The text as the server sent it, and as a reader would see it: percent-decoded up to a few rounds,
 * and with terminal formatting removed. Escape digits and color parameters are letters and digits
 * after normalization, so without these views they would split an echoed credential into runs too
 * short to match. Views are indexed by kind, so the same kind of every field can be joined. A text
 * with fewer decode rounds repeats its last one. Each view is no longer than the text.
 */
function proseViews(text: string): string[] {
  const decoded = [text];
  for (let round = 0; round < MAX_PERCENT_DECODE_ROUNDS; round += 1) {
    const last = decoded.at(-1)!;
    decoded.push(/%[0-9a-f]{2}/i.test(last) ? decodePercentEscapes(last) : last);
  }
  return decoded.flatMap((view) => [view, view.replaceAll(TERMINAL_FORMATTING, '')]);
}

/** Decodes each run of percent escapes, as UTF-8 when it is valid and byte by byte otherwise. */
function decodePercentEscapes(text: string): string {
  return text.replaceAll(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replaceAll(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
  });
}

function comparable(text: string): string {
  return text.normalize('NFKC').replaceAll(/[^A-Za-z0-9]/g, '');
}

// The public type prefixes of the credentials the cloud issues: CLI access tokens, refresh
// credentials and API keys. Only these literals are stripped, so no part of a secret is ever taken
// for one.
const CREDENTIAL_TYPE_PREFIXES = ['adc_cli_', 'adc_refresh_', 'adc_live_'] as const;

/** The credential without its public type prefix, when it starts with a known one. */
function secretPart(credential: string): string {
  const prefix = CREDENTIAL_TYPE_PREFIXES.find((candidate) => credential.startsWith(candidate));
  return prefix ? credential.slice(prefix.length) : credential;
}

function revealsSecret(text: string, secret: string): boolean {
  if (!secret) return false;
  // A secret shorter than one run is matched whole.
  if (secret.length <= CREDENTIAL_RUN_LENGTH) return text.includes(secret);
  for (let start = 0; start + CREDENTIAL_RUN_LENGTH <= secret.length; start += 1) {
    if (text.includes(secret.slice(start, start + CREDENTIAL_RUN_LENGTH))) return true;
  }
  return false;
}

function collectStrings(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (depth > 8 || !value || typeof value !== 'object') return [];
  return Object.values(value).flatMap((item) => collectStrings(item, depth + 1));
}

// Invisible format characters: bidirectional controls, which can reorder what a terminal shows, and
// zero-width characters.
const FORMAT_CHARACTER = /^\p{Cf}$/u;
const LINE_SEPARATOR = /^[\p{Zl}\p{Zp}]$/u;

/**
 * Server prose for a terminal: control characters and line separators become spaces, format
 * characters such as bidirectional overrides are removed, and long text is cut at a code point.
 */
export function readCloudServerText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const printable = [...value]
    .map((char) => {
      if (isControlCharacter(char.codePointAt(0)!) || LINE_SEPARATOR.test(char)) return ' ';
      return FORMAT_CHARACTER.test(char) ? '' : char;
    })
    .join('')
    .trim();
  if (!printable) return undefined;
  const chars = [...printable];
  return chars.length > MAX_SERVER_TEXT_LENGTH
    ? `${chars.slice(0, MAX_SERVER_TEXT_LENGTH).join('')}…`
    : printable;
}

/** A C0 or C1 control character, including DEL: server text never reaches the terminal with one. */
export function isControlCharacter(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

export function isCloudTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isCloudText);
}

export async function fetchCloudApi(url: URL, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'manual' });
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      'Could not reach the cloud session API.',
      { hint: 'Verify the cloud API origin and network connection before retrying.' },
      error,
    );
  }
  return requireCloudApiAnswer(response, url.origin);
}

/**
 * Refuses a redirect or a web page, which the cloud API never answers with. The caller sends the
 * request with `redirect: 'manual'`, so no credential follows a redirect.
 */
export function requireCloudApiAnswer(response: Response, origin: string): Response {
  const { status } = response;
  const redirected = status >= 300 && status < 400;
  if (!redirected && !isWebPage(response)) return response;
  void response.body?.cancel().catch(() => undefined);
  throw unexpectedCloudApiAnswer(origin, status);
}

// A 5xx or 429 page is not one: a gateway answers with it while the API is unavailable or rate limits.
function isWebPage(response: Response): boolean {
  const type = response.headers.get('content-type') ?? '';
  return response.status < 500 && response.status !== 429 && /^\s*text\/html\b/i.test(type);
}

export function isUnexpectedCloudApiAnswer(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === CLOUD_RESPONSE_REASONS.unexpectedAnswer.reason
  );
}

export function unexpectedCloudApiAnswer(origin: string, status: number): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `${origin} did not answer as the cloud API (HTTP ${status}).`,
    {
      reason: CLOUD_RESPONSE_REASONS.unexpectedAnswer.reason,
      origin,
      status,
      hint:
        'Set AGENT_DEVICE_CLOUD_BASE_URL to the cloud API origin, then run agent-device auth login. ' +
        'With an API key, set AGENT_DEVICE_CLOUD_API_KEY_ORIGIN to the same origin.',
    },
  );
}

export function containsCloudCredential(value: unknown, credentials: readonly string[]): boolean {
  const json = JSON.stringify(value);
  return (
    json !== undefined &&
    credentials.some((credential) => json.includes(JSON.stringify(credential).slice(1, -1)))
  );
}

export function cloudUrlContainsCredential(value: string, credentials: readonly string[]): boolean {
  let url = value;
  for (let depth = 0; depth < 4; depth += 1) {
    if (containsCloudCredential(url, credentials)) return true;
    if (!/%[0-9a-f]{2}/i.test(url)) return false;
    try {
      url = decodeURIComponent(url);
    } catch {
      return true;
    }
  }
  return true;
}

/** A cloud timestamp in canonical UTC ISO form, or undefined for an invalid one. */
export function canonicalCloudTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(
    value,
  );
  if (!parts) return;
  const local = `${parts[1]}.${(parts[2] ?? '').slice(0, 3).padEnd(3, '0')}`;
  const localMs = Date.parse(`${local}Z`);
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString() !== `${local}Z`) return;
  const utc = Date.parse(`${local}${parts[3]}`);
  if (Number.isFinite(utc)) return new Date(utc).toISOString();
}
