import {
  capRedacted,
  isSecretName,
  redactNetworkLogText,
  redactNetworkPayload,
  redactUrlField,
  REDACTED,
} from './network-redaction.ts';

/** What the capture knows of a request body that a HAR entry has no field for. */
type HarRequestBody = Readonly<{ truncated: boolean; base64: boolean }>;
/** A response says itself, in `content.encoding`, that its body is base64. */
type HarResponseBody = Pick<HarRequestBody, 'truncated'>;

/** The fields of a HAR 1.2 entry that hold a body. Every other field is read by its name and its shape. */
type HarBodies = Readonly<{
  request: Readonly<{
    postData?: Readonly<{ mimeType?: string; text?: string | undefined }> | undefined;
  }>;
  response: Readonly<{
    content?: Readonly<{ text?: string | undefined; encoding?: string | undefined }> | undefined;
  }>;
}>;

const URL_FIELDS: ReadonlySet<string> = new Set(['url', 'redirectURL']);
/** Parsed copies of the URL's query, which the URL hides whole, and of a form, which the body text holds. */
const PARSED_COPY_FIELDS: ReadonlySet<string> = new Set(['queryString', 'params']);

/**
 * One HAR entry with the credentials `network dump` hides. The entry keeps its HAR shape. Cookies, the query
 * and the parsed fields of a form become empty lists. A base64 body is not readable text, so its size stands
 * in for it. Any text longer than `maxTextChars` is cut and marked.
 */
export function redactHarEntry<Entry extends HarBodies>(
  entry: Entry,
  bodies: Readonly<{ request: HarRequestBody; response: HarResponseBody }>,
  maxTextChars: number,
): Entry {
  const { text: requestText, ...postData } = entry.request.postData ?? {};
  const { text: responseText, ...content } = entry.response.content ?? {};
  const base64 = content.encoding === 'base64';
  if (base64) delete content.encoding;
  const fields = redactField(
    {
      ...entry,
      request: { ...entry.request, ...(entry.request.postData ? { postData } : {}) },
      response: { ...entry.response, ...(entry.response.content ? { content } : {}) },
    },
    maxTextChars,
  ) as Entry;
  return {
    ...fields,
    request: {
      ...fields.request,
      ...(requestText === undefined
        ? {}
        : {
            postData: {
              ...fields.request.postData,
              text: redactBody(requestText, bodies.request, maxTextChars),
            },
          }),
    },
    response: {
      ...fields.response,
      ...(responseText === undefined
        ? {}
        : {
            content: {
              ...fields.response.content,
              text: redactBody(responseText, { ...bodies.response, base64 }, maxTextChars),
            },
          }),
    },
  };
}

function redactBody(text: string, { truncated, base64 }: HarRequestBody, max: number): string {
  if (base64) return `[base64 body, ${text.length} chars]`;
  return capRedacted(text, max, (head, cut) =>
    redactNetworkPayload(text, head, max, cut || truncated),
  );
}

function redactField(value: unknown, max: number): unknown {
  if (typeof value === 'string') return capRedacted(value, max, redactNetworkLogText);
  if (Array.isArray(value)) return value.map((item) => redactField(item, max));
  if (value === null || typeof value !== 'object') return value;
  // A header or a trailer names its secret in `name` and holds it in `value`.
  const namesSecret = 'name' in value && typeof value.name === 'string' && isSecretName(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (PARSED_COPY_FIELDS.has(key)) return [key, []];
      if (isSecretName(key) || (namesSecret && key === 'value')) {
        return [key, Array.isArray(field) ? [] : REDACTED];
      }
      if (URL_FIELDS.has(key) && typeof field === 'string') {
        return [key, capRedacted(field, max, redactUrlField)];
      }
      return [key, redactField(field, max)];
    }),
  );
}
