import {
  resolveDaemonCodeIdentity,
  type DaemonCodeIdentity,
} from '@agent-device/host-kit/code-identity';
import { findProjectRoot } from '@agent-device/host-kit/version';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { asAppError } from '@agent-device/kernel/errors';
import { describeMacOsAppBackend, type MacOsAppBackend } from '@agent-device/contracts/session';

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

/**
 * The macOS app backend a daemon publishes for `daemon status`. Only a macOS host has one, and an
 * invalid value is left out: it fails only macOS sessions (ADR 0031), never daemon startup.
 */
export function publishedMacOsAppBackend(
  env: Readonly<EnvMap>,
  platform: NodeJS.Platform,
): MacOsAppBackend | undefined {
  if (platform !== 'darwin') return undefined;
  return describeMacOsAppBackend((name) => env[name]);
}

/**
 * Thrown by `startDaemonRuntime` when the daemon must not run: its policy is unusable,
 * another daemon owns the state dir, or the host denied its loopback listen. `details.exitCode` is
 * the code the executable exits with.
 */
export function daemonStartupExitCode(error: unknown): number {
  const exitCode = asAppError(error).details?.exitCode;
  return typeof exitCode === 'number' ? exitCode : 1;
}
