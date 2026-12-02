import crypto from 'node:crypto';

/**
 * The digests that stand for a session name inside a client or run ID.
 *
 * `current` is for a new scope and no two names share its input. UTF-8 names a string without loss
 * unless it holds a lone surrogate, which UTF-8 writes as U+FFFD. Such a name, and a name that holds
 * U+FFFD itself, hashes its UTF-16 code units behind a byte that UTF-8 never produces.
 *
 * `earlier` hashes the UTF-8 form of every name, as earlier builds did. Only a session whose own
 * saved connection already holds it may keep it. For any other name the two are equal.
 */
export function sessionIdentityDigests(identity: string): { current: string; earlier: string } {
  const utf8 = Buffer.from(identity, 'utf8');
  const lossless = utf8.includes('\uFFFD')
    ? Buffer.concat([Buffer.from([0xff]), Buffer.from(identity, 'utf16le')])
    : utf8;
  return { current: digest(lossless), earlier: digest(utf8) };
}

/** Preserve earlier scopes for ordinary tuples. Frame tuples with ambiguous legacy encodings. */
export function connectionIdentityDigests(parts: readonly (string | undefined)[]): {
  current: string;
  earlier: string;
} {
  const identity = parts.join('\0');
  if (parts.some((part) => part === '' || part?.includes('\0'))) {
    return {
      current: digest(Buffer.concat([Buffer.from([0xfe]), Buffer.from(JSON.stringify(parts))])),
      earlier: digest(Buffer.from(identity)),
    };
  }
  return sessionIdentityDigests(identity);
}

function digest(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}
