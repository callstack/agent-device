import type {
  AppLogBackgroundProcess,
  AppLogOutputSink,
  AppLogProcessStart,
} from '@agent-device/contracts/app-log-runtime';
import type { HostCommandResult } from '@agent-device/contracts/platform-runtime-host';
import { bestEffortAppLogCheck } from '@agent-device/capture-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  apksimInstance,
  controlUnavailable,
  instanceRoot,
  isPongReply,
  type ControlStream,
} from './control.ts';
import { crashNotice } from './crash.ts';
import type { ApksimProcesses } from './lifecycle.ts';
import { openOwnedApksimStream, ownedApksimControl, ownedApksimSocketId } from './owner.ts';

// Both tags repeat typed text: `droidsim-ctl` logs each control line, `droidsim-ime` each commit.
const FOLLOW_ARGS = ['logcat', '-f', 'droidsim-ctl:S', 'droidsim-ime:S'];
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const ENDED: HostCommandResult = { stdout: '', stderr: '', exitCode: 0 };

export type ApksimLogProcesses = Pick<ApksimProcesses, 'attachment' | 'crashReport' | 'owns'>;

/** Streams through a control socket the daemon holds, so a stopped daemon leaves no process. */
export function apksimAppLogPlan(
  device: DeviceInfo,
  appBundleId: string,
  processes: ApksimLogProcesses,
) {
  return {
    resolvePid: async () => {
      const socket = await runningApp(device, processes);
      // Another package can take the instance while the session keeps this log.
      return socket && processes.owns(instanceOf(device), appBundleId) ? socket : '';
    },
    command: () => ({ kind: 'android-adb', serial: device.id, args: FOLLOW_ARGS }) as const,
    start: followControlSocket(device, processes),
  };
}

export async function doctorApksimAppLogs(
  device: DeviceInfo,
  appBundleId: string | undefined,
  signal: AbortSignal,
  processes: ApksimLogProcesses,
) {
  const control = ownedApksimControl(root(device), attachmentOf(device, processes));
  const apksimControlAvailable = await bestEffortAppLogCheck(
    async () => isPongReply(await control('ping', signal)),
    signal,
  );
  const crash = apksimControlAvailable
    ? undefined
    : await processes.crashReport(instanceOf(device), appBundleId, signal);
  return {
    backend: 'android',
    checks: { apksimControlAvailable },
    notes: crash === undefined ? [] : Object.values(crashNotice(crash.path, crash.packageName)),
  } as const;
}

function instanceOf(device: DeviceInfo): string {
  const instance = apksimInstance(device.id);
  if (!instance) throw new AppError('INVALID_ARGS', 'App logs require an APKSim instance.');
  return instance;
}

function root(device: DeviceInfo): string {
  return instanceRoot(instanceOf(device));
}

function attachmentOf(device: DeviceInfo, processes: ApksimLogProcesses) {
  return () => processes.attachment(instanceOf(device));
}

async function runningApp(device: DeviceInfo, processes: ApksimLogProcesses): Promise<string> {
  try {
    return await ownedApksimSocketId(root(device), attachmentOf(device, processes));
  } catch (error) {
    if (controlUnavailable(error)) return '';
    throw error;
  }
}

function followControlSocket(
  device: DeviceInfo,
  processes: ApksimLogProcesses,
): AppLogProcessStart {
  return async ({ command, output }, signal) => {
    if (command.kind !== 'android-adb' || command.serial !== device.id)
      throw new AppError('INVALID_ARGS', 'APKSim app logs accept only their own logcat command.');
    try {
      return streamProcess(
        await openOwnedApksimStream(
          root(device),
          attachmentOf(device, processes),
          command.args.join(' '),
          signal,
        ),
        output,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (!appWentAway(error)) throw error;
      // The app exited after its socket was resolved. An ended stream makes the monitor look again.
      return { wait: Promise.resolve(ENDED), terminate: noop, [Symbol.asyncDispose]: noop };
    }
  };
}

const noop = async () => undefined;

function appWentAway(error: unknown): boolean {
  return controlUnavailable(error) || (error instanceof AppError && error.code === 'DEVICE_IN_USE');
}

function streamProcess(stream: ControlStream, output: AppLogOutputSink): AppLogBackgroundProcess {
  const wait = forwardStream(stream, output).then(() => ENDED);
  const terminate = async () => {
    stream.close();
    await wait.catch(() => undefined);
  };
  void wait.catch(() => undefined);
  return { wait, terminate, [Symbol.asyncDispose]: terminate };
}

/**
 * Reads without waiting for writes: apksim answers no other control command while this socket has
 * unread data. The sink keeps the order of its writes, so the last one settles after the rest.
 */
async function forwardStream(stream: ControlStream, output: AppLogOutputSink): Promise<void> {
  const decoder = new TextDecoder();
  let pending = 0;
  let endsLine = true;
  let failure: { error: unknown } | undefined;
  let lastWrite = Promise.resolve();
  const write = (text: string, bytes: number) => {
    pending += bytes;
    lastWrite = output.write(text).then(
      () => {
        pending -= bytes;
      },
      (error: unknown) => {
        failure ??= { error };
        stream.close();
      },
    );
  };
  for await (const chunk of stream.chunks) {
    if (pending + chunk.length > MAX_PENDING_BYTES) {
      stream.close();
      throw new AppError('COMMAND_FAILED', 'App-log output fell behind the APKSim log stream.');
    }
    write(decoder.decode(chunk, { stream: true }), chunk.length);
    endsLine = chunk.at(-1) === 10;
  }
  if (!endsLine) write(`${decoder.decode()}\n`, 0);
  await lastWrite;
  if (failure) throw failure.error;
}
