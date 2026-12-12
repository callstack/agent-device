import {
  resolveDaemonCodeIdentity,
  type DaemonCodeIdentity,
} from '@agent-device/host-kit/code-identity';
import { findProjectRoot } from '@agent-device/host-kit/version';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError, asAppError } from '@agent-device/kernel/errors';
import { describeMacOsAppBackend, type MacOsAppBackend } from '@agent-device/contracts/session';
import { DAEMON_LIFECYCLE_REASONS } from '@agent-device/daemon-contracts/daemon-resolution';
import { withCommandHost } from '@agent-device/host-kit/command';
import {
  createRuntimeStateHandle,
  type RuntimeStateHandle,
} from '@agent-device/host-kit/runtime-slots';
import { createStartupRollback, type StartupRollback } from './server-shutdown.ts';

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

export type RuntimeStartup = {
  rollback: StartupRollback;
  runtimeState: RuntimeStateHandle;
  startupRecovered: Promise<void>;
};

/** Bind under the launch host, then run startup and rollback under the host the binding returned. */
export async function withRuntimeStartup<Binding extends { host: HostEnvironment }, T>(
  initialHost: HostEnvironment,
  bind: (rollback: StartupRollback) => Promise<Binding>,
  start: (binding: Binding, startup: RuntimeStartup) => Promise<T>,
): Promise<T> {
  const runtimeState = createRuntimeStateHandle();
  return await runtimeState.run(async () => {
    const rollback = createStartupRollback();
    rollback.onRollback(() => runtimeState.dispose());
    const recovery = Promise.withResolvers<void>();
    void recovery.promise.catch(() => {});
    let host = initialHost;
    try {
      const binding = await withCommandHost({ host, requestEnv: undefined }, () => bind(rollback));
      host = binding.host;
      const runtime = await withCommandHost({ host, requestEnv: undefined }, () =>
        start(binding, { rollback, runtimeState, startupRecovered: recovery.promise }),
      );
      recovery.resolve();
      return runtime;
    } catch (error) {
      recovery.reject(
        new AppError('COMMAND_FAILED', 'Daemon startup failed.', {
          reason: DAEMON_LIFECYCLE_REASONS.startupFailed.reason,
        }),
      );
      await withCommandHost({ host, requestEnv: undefined }, () => rollback.run());
      throw error;
    }
  });
}
