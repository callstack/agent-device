import { asAppError } from '@agent-device/kernel/errors';
import {
  daemonRegistrationRefusalHint,
  daemonStartupExitCode,
  reportDaemonClose,
  startDaemonRuntime,
} from '@agent-device/daemon';
import {
  isStandaloneDaemon,
  openDaemonStartupProgress,
  ownDaemonStopSignals,
} from '@agent-device/daemon-contracts/daemon-startup-phases';

// The executable owns the process: signals, fatal-error handlers and the exit code. The runtime
// only reports when it has closed, whoever closed it.
// The root's composition enters as a factory behind a function-scoped `await import`: the server
// loads it after acquiring registration for a hosted attachment. The import keeps the eager
// closure of this entry on the operational server (ADR 0019).
async function runDaemon(): Promise<void> {
  // Before the first await, so no stop signal ever meets the default action.
  const signals = ownDaemonStopSignals(process);
  const { captureHostEnvironment } = await import('@agent-device/host-kit/environment');
  const host = captureHostEnvironment(process);
  const startupProgress = openDaemonStartupProgress(host.env, process);
  startupProgress.report('modules-loaded');
  const start = async () => {
    // The binding precedes the runtime: the daemon's identity reads never answer from a reader
    // that binds later.
    const { bindDaemonIdentityReader } = await import('@agent-device/plugins/plugin-sync');
    await bindDaemonIdentityReader(host.env);
    return await startDaemonRuntime({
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
  };
  // A standalone daemon prepares its own host's plugins before its composition reads the store. A
  // launched or hosted-attachment child uses the committed selections its launcher prepared.
  const runtime = isStandaloneDaemon(host.env)
    ? await (
        await import('@agent-device/plugins/plugin-sync')
      ).startStandaloneDaemon(host, start, signals.signal)
    : await start();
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
  signals.started(() => closeAndExit(0));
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

runDaemon().catch((error) => {
  const { message, details } = asAppError(error);
  const hint = daemonRegistrationRefusalHint(details);
  process.stderr.write(`Daemon error: ${message}\n${hint === undefined ? '' : `${hint}\n`}`);
  process.exit(daemonStartupExitCode(error));
});
