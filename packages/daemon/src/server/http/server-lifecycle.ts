import {
  resolveDaemonCodeIdentity,
  type DaemonCodeIdentity,
} from '@agent-device/host-kit/code-identity';
import { findProjectRoot } from '@agent-device/host-kit/version';

export { readVersion } from '@agent-device/host-kit/version';

/** What a daemon publishes about the code it is running: the entry its own process loaded. */
export async function resolveRunningDaemonCodeIdentity(): Promise<DaemonCodeIdentity> {
  return await resolveDaemonCodeIdentity({ entry: process.argv[1], root: findProjectRoot() });
}

/** Reads a decimal integer env value; unset, empty, and any other spelling read as unset. */
export function parseIntegerEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}
