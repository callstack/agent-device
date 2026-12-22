import fs from 'node:fs';
import path from 'node:path';
import { resolveSessionDir } from '@agent-device/daemon-contracts/session-artifact-paths';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { isSafeSessionSegment } from '@agent-device/host-kit/session-paths';
import { errorMessage } from '@agent-device/kernel/errors';

/**
 * #2833: the bounded marker an idle-expired session leaves behind, so the next command that finds no
 * session on that key answers `SESSION_NOT_FOUND` with a typed `details.reason` naming why the
 * session is gone and its device released, instead of the bare "Run open first" that reads like the
 * agent never opened anything.
 *
 * Same shape and lifetime as the repair tombstone (`@agent-device/daemon-contracts/session-repair-tombstone`): keyed by the
 * session's own store key, and bounded by `expiresAt` so an old marker never shadows an unrelated
 * future session that happens to reuse the name.
 */
export type IdleSessionTombstone = {
  owner: string;
  expiredAtMs: number;
  expiresAt: number;
  /** The inactivity window that was in force when the session was expired. */
  idleExpiryMs: number;
  /** The device the expired session released, when it held a host-global claim. */
  deviceKey?: string;
};

const IDLE_SESSION_TOMBSTONE_FILENAME = 'idle-expiry.json';

/** The tombstone file inside one session directory. Single owner of the file name. */
export function resolveIdleSessionTombstonePath(sessionDir: string): string {
  return path.join(sessionDir, IDLE_SESSION_TOMBSTONE_FILENAME);
}

/**
 * Parses/validates a tombstone file at `tombstonePath`; `undefined` if missing, malformed, or expired.
 *
 * Every field is checked against the range the writer could have produced rather than just its type,
 * because `JSON.parse` accepts numbers no clock can hold: `1e400` parses to `Infinity`, which is after
 * every date and would let one damaged marker explain this session key's absences forever. The device
 * key is checked for the same reason — it is quoted back to the agent as the device to re-claim, so a
 * value the writer never produces must not reach that sentence.
 */
export function readIdleSessionTombstoneFile(
  tombstonePath: string,
): IdleSessionTombstone | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(tombstonePath, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isIdleSessionTombstone(parsed) ? parsed : undefined;
}

/** The writer's range guarantees, applied to an untyped parse before it is one. */
function isIdleSessionTombstone(value: unknown): value is IdleSessionTombstone {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.expiresAt !== 'number' || !Number.isFinite(candidate.expiresAt)) {
    return false;
  }
  if (candidate.expiresAt <= Date.now()) return false;
  if (typeof candidate.owner !== 'string') return false;
  if (!isFiniteTimestamp(candidate.expiredAtMs) || !isFiniteTimestamp(candidate.idleExpiryMs)) {
    return false;
  }
  if (candidate.deviceKey !== undefined && typeof candidate.deviceKey !== 'string') return false;
  return true;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * #2833: drops the bounded marker an idle-expired session leaves, so the next command on that key
 * learns why its session is gone instead of being told to run `open`. Best effort — the expiry
 * already happened, and a marker that cannot be written must not undo it.
 */
export function writeIdleSessionTombstoneFile(
  sessionsDir: string,
  sessionName: string,
  tombstone: IdleSessionTombstone,
): void {
  try {
    const sessionDir = resolveSessionDir(sessionsDir, sessionName);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(resolveIdleSessionTombstonePath(sessionDir), `${JSON.stringify(tombstone)}\n`);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'idle_expiry_tombstone_write_failed',
      data: {
        session: sessionName,
        error: errorMessage(error),
      },
    });
  }
}

/**
 * #2833: the non-expired idle-expiry marker this exact session key left when it was expired, or
 * `undefined`. Total by design: a name that cannot address a session directory has no marker rather
 * than the `INVALID_ARGS` `resolveSessionDir` would raise, because this read runs on an error path
 * where a throw would replace the caller's own failure with an internal one.
 *
 * The recorded owner has to be the key being asked about, not merely a session that shares its
 * directory. A session name becomes a directory through `safeSessionName`, which is a many-to-one
 * encoding — the same one every other session artifact shares, and one no marker may quietly fork
 * from — so two distinct keys can land in one directory. Answering for either of them with the
 * other's expiry would report the wrong window and, worse, the wrong device as the one this caller
 * just lost. Absent rather than borrowed is the safe answer.
 */
export function readIdleSessionTombstoneFor(
  sessionsDir: string,
  sessionName: string,
): IdleSessionTombstone | undefined {
  if (!isSafeSessionSegment(sessionName)) return undefined;
  const tombstone = readIdleSessionTombstoneFile(
    resolveIdleSessionTombstonePath(resolveSessionDir(sessionsDir, sessionName)),
  );
  return tombstone?.owner === sessionName ? tombstone : undefined;
}

/**
 * #2833: a fresh `open` on this key clears the idle-expiry marker, so a later `SESSION_NOT_FOUND`
 * for a DIFFERENT removal of this session (an explicit `close`, a lease expiry) can't borrow the
 * old expiry's explanation. Best effort, like the write.
 */
export function clearIdleSessionTombstoneFile(sessionsDir: string, sessionName: string): void {
  try {
    fs.rmSync(resolveIdleSessionTombstonePath(resolveSessionDir(sessionsDir, sessionName)), {
      force: true,
    });
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'idle_expiry_tombstone_clear_failed',
      data: {
        session: sessionName,
        error: errorMessage(error),
      },
    });
  }
}
