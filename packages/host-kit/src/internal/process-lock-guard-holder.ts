import fs from 'node:fs';
import { isProcessPid } from './owner-identity.ts';

export type GuardHolder = Readonly<{
  pid: number;
  startTime: string | null;
  token: string;
  pidNamespace?: string;
}>;

// The boot ID scopes a Linux namespace inode to its kernel. The proc mount must resolve our PID
// in the same namespace as process.kill, or start-time observations cannot prove ownership.
export function currentGuardPidNamespace(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    if (fs.readlinkSync('/proc/self') !== String(process.pid)) return undefined;
    const namespace = fs.readlinkSync('/proc/self/ns/pid');
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (bootId && /^pid:\[\d+\]$/.test(namespace)) return `${bootId}:${namespace}`;
  } catch {
    // When proc is unavailable, the holder cannot be proven gone.
  }
  return undefined;
}

export function canObserveGuardHolder(holder: GuardHolder): boolean {
  if (process.platform !== 'linux') return holder.pidNamespace === undefined;
  return holder.pidNamespace !== undefined && holder.pidNamespace === currentGuardPidNamespace();
}

const GUARD_TOKEN = /^[0-9a-f-]{36}$/;

export function readGuardHolder(
  mutexPath: string,
): { holder: GuardHolder; ageMs: number } | undefined {
  let contents: string;
  let ageMs: number;
  try {
    contents = fs.readFileSync(mutexPath, 'utf8');
    ageMs = Date.now() - fs.statSync(mutexPath).mtimeMs;
  } catch {
    // Absent, a legacy directory guard, or unreadable: nothing here names a holder to judge.
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (!isProcessPid(record.pid) || typeof record.token !== 'string') return undefined;
  if (!GUARD_TOKEN.test(record.token)) return undefined;
  if (record.startTime !== null && typeof record.startTime !== 'string') return undefined;
  return {
    holder: {
      pid: record.pid,
      startTime: record.startTime,
      token: record.token,
      pidNamespace: typeof record.pidNamespace === 'string' ? record.pidNamespace : undefined,
    },
    ageMs,
  };
}
