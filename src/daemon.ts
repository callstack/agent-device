import { asAppError } from '@agent-device/kernel/errors';
import { daemonStartupExitCode, reportDaemonClose, startDaemonRuntime } from '@agent-device/daemon';
import {
  isStandaloneDaemon,
  openDaemonStartupProgress,
} from '@agent-device/daemon-contracts/daemon-startup-phases';

// The executable owns the process: signals, fatal-error handlers and the exit code. The runtime
// only reports when it has closed, whoever closed it.
// The root's composition enters as a factory behind a function-scoped `await import`: the server
// loads it after acquiring registration for a hosted attachment. The import keeps the eager
// closure of this entry on the operational server (ADR 0019).
async function runDaemon(): Promise<void> {
  const { captureHostEnvironment } = await import('@agent-device/host-kit/environment');
  const host = captureHostEnvironment(process);
  const startupProgress = openDaemonStartupProgress(host.env, process);
  startupProgress.report('modules-loaded');
  const start = () =>
    startDaemonRuntime({
      host,
      startupProgress,
      bindAttachment:
        host.env.AGENT_DEVICE_HOSTED_ATTACHMENT === undefined
          ? undefined
          : async (stateDir) =>
              (await import('./cli/connection/cloud-attachment.ts')).bindHostedDaemon(
                host,
                stateDir,
              ),
      composeDeps: async (input) => {
        const deps = await (await import('./daemon-composition.ts')).createDaemonRuntimeDeps(input);
        startupProgress.report('composition-loaded');
        return deps;
      },
    });
  // A standalone daemon prepares its own host's plugins before its composition reads the store. A
  // launched or hosted-attachment child uses the committed selections its launcher prepared.
  const startup = isStandaloneDaemon(host.env)
    ? await startStandalone(host, start)
    : { runtime: await start(), signaled: false };
  const { runtime } = startup;
  // Interrupted while it installed plugins: nothing started, so nothing has to close.
  if (!runtime) process.exit(0);
  let exitCode = 0;
  const closeAndExit = (code: number, cause?: unknown): void => {
    exitCode = Math.max(exitCode, code);
    // A failed close is reported once, through `closed` below.
    void runtime.close({ cause }).catch(() => {});
  };
  const failFatally = (error: unknown): void => {
    process.stderr.write(`Daemon error: ${asAppError(error).message}\n`);
    closeAndExit(1, error);
  };
  process.on('SIGINT', () => closeAndExit(0));
  process.on('SIGTERM', () => closeAndExit(0));
  process.on('SIGHUP', () => closeAndExit(0));
  // A signal a standalone daemon received while its runtime started closes that runtime now.
  if (startup.signaled) closeAndExit(0);
  process.on('uncaughtException', failFatally);
  process.on('unhandledRejection', (reason) =>
    failFatally(reason instanceof Error ? reason : new Error(String(reason))),
  );
  // Unfinished work is written for every close, whoever started it: a signal, the idle reap or a
  // quiesce. The registration may be held on purpose, and this is the only record of why.
  if ((await reportDaemonClose({ closed: runtime.closed, stderr: process.stderr })).failed) {
    exitCode = 1;
  }
  process.exit(exitCode);
}

/**
 * A standalone daemon prepares its plugins first. SIGINT or SIGTERM during the preparation stops npm
 * and skips startup. One that arrives while the runtime starts is recorded instead, and the entry
 * closes that runtime as soon as its own handlers are installed: these handlers stay until the
 * runtime is returned, and the entry installs its own before any signal can be delivered.
 */
async function startStandalone<T>(
  host: { env: NodeJS.ProcessEnv },
  start: () => Promise<T>,
): Promise<{ runtime: T | undefined; signaled: boolean }> {
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const { startStandaloneDaemon } = await import('@agent-device/plugins/plugin-sync');
    const runtime = await startStandaloneDaemon(host, start, interrupted.signal);
    return { runtime, signaled: interrupted.signal.aborted };
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

runDaemon().catch((error) => {
  process.stderr.write(`Daemon error: ${asAppError(error).message}\n`);
  process.exit(daemonStartupExitCode(error));
});
