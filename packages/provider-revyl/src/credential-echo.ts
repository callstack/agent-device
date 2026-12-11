/**
 * Whether a response body repeats a credential: in its raw bytes, URL-encoded, or in any JSON key or
 * string, also after percent-decoding. A body that repeats it must not reach an error, a capture or
 * another origin.
 */
export function echoesCredential(body: Uint8Array, credential: string): boolean {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (bytes.includes(credential) || bytes.includes(encodeURIComponent(credential))) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return false;
  }
  return jsonStrings(parsed).some((value) => percentDecoded(value).includes(credential));
}

function jsonStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([key, item]) => [key, ...jsonStrings(item)]);
  return [];
}

/** The value with every valid percent-escape run decoded, repeatedly, so double encoding counts. */
function percentDecoded(value: string): string {
  let current = value;
  for (let round = 0; round < 3; round += 1) {
    const next = current.replaceAll(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
    if (next === current) return current;
    current = next;
  }
  return current;
}
