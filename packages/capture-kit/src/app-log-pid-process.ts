import { asAppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type { LogBackend } from '@agent-device/contracts/observability';
import type {
  AppLogBackgroundProcess,
  AppLogLiveHandle,
  AppLogLiveSnapshot,
  AppLogProcessStart,
  AppLogProcessCommand,
  AppLogRuntimeHost,
} from '@agent-device/contracts/app-log-runtime';
import {
  createAppLogLiveHandleFromFinish,
  settleAppLogCleanupSteps,
} from './app-log-live-handle.ts';
import { monitorPidScopedProcess } from './app-log-pid-monitor.ts';

export type PidScopedAppLogProcessOptions = Readonly<{
  host: AppLogRuntimeHost;
  backend: LogBackend;
  outputPath: string;
  pidPath: string;
  processStart: AppLogProcessStart;
  setupSignal: AbortSignal;
  resolvePid(signal?: AbortSignal): Promise<string>;
  command(pid: string): AppLogProcessCommand | Promise<AppLogProcessCommand>;
  cleanupFailureMessage: string;
}>;

/** Owns the neutral retry and cleanup lifecycle for PID-scoped local log streams. */
export async function createPidScopedAppLogProcess(
  options: PidScopedAppLogProcessOptions,
): Promise<AppLogLiveHandle> {
  const initialPid = await options.resolvePid(options.setupSignal);
  options.setupSignal.throwIfAborted();
  const output = await options.host.outputs.openAppend(options.outputPath);
  let state: AppLogLiveSnapshot['state'] = 'recovering';
  let stopped = false;
  let active: AppLogBackgroundProcess | undefined;
  try {
    options.setupSignal.throwIfAborted();
    if (initialPid) {
      options.setupSignal.throwIfAborted();
      const setupController = new AbortController();
      const forwardAbort = () => setupController.abort(options.setupSignal.reason);
      options.setupSignal.addEventListener('abort', forwardAbort, { once: true });
      try {
        active = await options.processStart(
          {
            command: await options.command(initialPid),
            output,
            markerPath: options.pidPath,
          },
          setupController.signal,
        );
      } finally {
        options.setupSignal.removeEventListener('abort', forwardAbort);
      }
      options.setupSignal.throwIfAborted();
      state = 'active';
    }
  } catch (error) {
    await settleAppLogCleanupSteps(
      new Set([
        async () => await active?.terminate(),
        async () => {
          await active?.wait;
        },
        async () => await active?.[Symbol.asyncDispose](),
        async () => await output[Symbol.asyncDispose](),
      ]),
    );
    throw error;
  }
  // Finish and a monitor that failed on its own both close the sink. It closes once; a failed
  // close is retried by the next finish.
  let outputDisposal: Promise<void> | undefined;
  const disposeOutput = async () =>
    await (outputDisposal ??= Promise.resolve(output[Symbol.asyncDispose]()).catch(
      (error: unknown) => {
        outputDisposal = undefined;
        throw error;
      },
    ));
  // A stop aborts a PID lookup in flight instead of waiting for its timeout.
  const stopping = new AbortController();
  let failure: AppLogLiveSnapshot['failure'];
  const monitor = monitorPidScopedProcess({
    initialProcess: active && initialPid ? { pid: initialPid, process: active } : undefined,
    stopped: () => stopped,
    setActive: (process) => {
      active = process;
    },
    setState: (next) => {
      state = next;
    },
    resolvePid: async (signal) =>
      await options.resolvePid(
        signal ? AbortSignal.any([stopping.signal, signal]) : stopping.signal,
      ),
    startProcess: async (pid) =>
      await options.processStart({
        command: await options.command(pid),
        output,
        markerPath: options.pidPath,
      }),
    sleep: async (milliseconds, signal) => await options.host.clock.sleep(milliseconds, signal),
  }).catch(async (error: unknown) => {
    state = 'failed';
    failure = describeMonitorFailure(error);
    // The monitor fails only after its child has drained, so nothing writes to the sink any more.
    await disposeOutput().catch(() => {});
  });
  const cleanupSteps = new Set([
    async () => {
      stopped = true;
      stopping.abort();
      await active?.terminate();
    },
    async () => await monitor,
    disposeOutput,
  ]);
  let finishPromise: ReturnType<typeof finishPidScopedProcess> | undefined;
  const finish = async () =>
    (finishPromise ??= finishPidScopedProcess({
      options,
      cleanupSteps,
      setState: (next) => {
        state = next;
      },
    }).then((outcome) => {
      if (outcome.status === 'cleanup-pending') finishPromise = undefined;
      return outcome;
    }));
  const startedAt = options.host.clock.now();
  return createAppLogLiveHandleFromFinish({
    inspect: () => ({
      backend: options.backend,
      state,
      startedAt,
      ...(failure ? { failure } : {}),
    }),
    finish,
  });
}

async function finishPidScopedProcess(
  input: Readonly<{
    options: PidScopedAppLogProcessOptions;
    cleanupSteps: Set<() => Promise<void>>;
    setState(state: AppLogLiveSnapshot['state']): void;
  }>,
) {
  const failures = await settleAppLogCleanupSteps(input.cleanupSteps);
  if (failures.length > 0) {
    input.setState('failed');
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: input.options.cleanupFailureMessage,
    } as const;
  }
  input.setState('ended');
  return {
    status: 'completed',
    result: {
      backend: input.options.backend,
      outputPath: input.options.outputPath,
      completedAt: input.options.host.clock.now(),
    },
  } as const;
}

function describeMonitorFailure(error: unknown): NonNullable<AppLogLiveSnapshot['failure']> {
  const failure = asAppError(error, 'COMMAND_FAILED');
  const reason = failure.details?.reason;
  return {
    code: failure.code,
    ...(typeof reason === 'string' ? { reason } : {}),
    message: failure.message,
  };
}
