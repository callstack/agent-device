import {
  capRedacted,
  isSecretName,
  redactNetworkLogText,
  redactNetworkPayload,
  redactUrlField,
  REDACTED,
} from './network-redaction.ts';

/** What the capture knows of a body that its text does not say. */
export type HarBodyCapture = Readonly<{ truncated: boolean; base64: boolean }>;

/** The fields of a HAR 1.2 entry that hold a body. Every other field is read by its name and its shape. */
type HarBodies = Readonly<{
  request: Readonly<{
    postData?: Readonly<{ mimeType?: string; text?: string | undefined }> | undefined;
  }>;
  response: Readonly<{
    content: Readonly<{ text?: string | undefined; encoding?: string | undefined }>;
  }>;
}>;

const URL_FIELDS: ReadonlySet<string> = new Set(['url', 'redirectURL']);
/** The parsed copy of the URL's query, which the URL hides whole. */
const QUERY_FIELD = 'queryString';

/**
 * One HAR entry with the credentials `network dump` hides. The entry keeps its HAR shape. A parsed copy of
 * something that is hidden whole, as the cookies and the query are, becomes an empty list. A base64 body is
 * not readable text, so its size stands in for it. Any text longer than `maxTextChars` is cut and marked.
 */
export function redactHarEntry<Entry extends HarBodies>(
  entry: Entry,
  bodies: Readonly<{ request: HarBodyCapture; response: HarBodyCapture }>,
  maxTextChars: number,
): Entry {
  const { postData } = entry.request;
  const { encoding: _encoding, text: responseText, ...content } = entry.response.content;
  const fields = redactField(
    {
      ...entry,
      request: { ...entry.request, postData: postData && { ...postData, text: undefined } },
      response: { ...entry.response, content },
    },
    maxTextChars,
  ) as Entry;
  const requestText = postData?.text;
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
      content: {
        ...fields.response.content,
        ...(responseText === undefined
          ? {}
          : { text: redactBody(responseText, bodies.response, maxTextChars) }),
      },
    },
  };
}

function redactBody(text: string, { truncated, base64 }: HarBodyCapture, max: number): string {
  if (base64) return `[base64 body, ${text.length} chars]`;
  return capRedacted(text, max, (head, cut) =>
    redactNetworkPayload(text, head, max, cut || truncated),
  );
}

function redactField(value: unknown, max: number): unknown {
  if (typeof value === 'string') return capRedacted(value, max, redactNetworkLogText);
  if (Array.isArray(value)) return value.map((item) => redactField(item, max));
  if (value === null || typeof value !== 'object') return value;
  // A header, a form field or a trailer names its secret in `name` and holds it in `value`.
  const namesSecret = 'name' in value && typeof value.name === 'string' && isSecretName(value.name);
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (key === QUERY_FIELD) return [key, []];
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
