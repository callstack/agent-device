import {
  resolveDaemonCodeOrigin,
  resolveDaemonCodeSignature,
  type DaemonCodeOrigin,
} from '@agent-device/host-kit/code-signature';
import { findProjectRoot } from '@agent-device/host-kit/version';

export { readVersion } from '@agent-device/host-kit/version';

export type DaemonCodeIdentity = { origin: DaemonCodeOrigin; codeSignature?: string };

/**
 * What a daemon publishes about the code it is running. Only a checkout is signed: clients compare
 * installed trees by origin and version alone. The cache loads on demand, which keeps it out of the
 * startup closure of an installed daemon.
 */
export async function resolveRunningDaemonCodeIdentity(): Promise<DaemonCodeIdentity> {
  const root = findProjectRoot();
  const origin = resolveDaemonCodeOrigin(root);
  if (origin === 'installed') return { origin };
  const { resolveCachedDaemonCodeSignature } =
    await import('@agent-device/host-kit/code-signature-cache');
  return {
    origin,
    codeSignature: resolveDaemonCodeSignature(root, resolveCachedDaemonCodeSignature),
  };
}

/** Reads a decimal integer env value; unset, empty, and any other spelling read as unset. */
export function parseIntegerEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}
