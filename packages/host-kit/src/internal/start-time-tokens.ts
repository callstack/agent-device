/** The last instant the four-digit-year `lstart` rendering can name: 9999-12-31T23:59:59Z. */
const POSIX_TOKEN_MAX_EPOCH_MS = 253_402_300_799_000;

/** A `macos:` token's whole-second start and microsecond remainder — the sysctl birth, verbatim; the addon writes seconds as a signed int64 and never zero. */
const MACOS_START_TOKEN = /^macos:([1-9]\d{0,18}):(0|[1-9]\d{0,5})$/;

/** The source of a start token. A `posix:` value has one only in the form a read writes. */
export function startTimeTokenSource(
  value: string,
): 'linux' | 'macos' | 'posix' | 'windows' | undefined {
  if (value.startsWith('linux:')) return 'linux';
  if (value.startsWith('macos:')) {
    const seconds = MACOS_START_TOKEN.exec(value)?.[1];
    return seconds && BigInt(seconds) <= 9223372036854775807n ? 'macos' : undefined;
  }
  const epochMs = /^posix:(0|[1-9]\d*000)$/.exec(value)?.[1];
  if (epochMs !== undefined && Number(epochMs) <= POSIX_TOKEN_MAX_EPOCH_MS) return 'posix';
  return /^\d{21}$/.test(value) ? 'windows' : undefined;
}

/** Positive proof of different lifetimes: two tokens from one source that differ. Unreadable, cross-source, malformed and raw `ps` strings prove nothing. */
export function processStartTimesDiffer(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  const source = startTimeTokenSource(left);
  return source !== undefined && source === startTimeTokenSource(right) && left !== right;
}
