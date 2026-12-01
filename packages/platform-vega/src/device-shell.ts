import {
  createCommandTimeoutError,
  runCmdBackground,
  type ExecOptions,
  type ExecResult,
} from '@agent-device/host-kit/command';
import { createRequestCanceledError } from '@agent-device/kernel/errors';

/**
 * One `vda -s <device> shell` kept open per device. A `vega device run-cmd` call starts the Vega CLI
 * each time, about 1.2 s; a command written to an open shell returns in a few milliseconds. The
 * device command's stderr is discarded; a result's stderr only ever names why the shell closed.
 * A command whose caller cancels or whose `timeoutMs` passes rejects, as `runCmd` does; a shell that
 * ends for another reason answers the closed exit code.
 */
export type VegaDeviceShell = {
  run(command: string, options?: Pick<ExecOptions, 'signal' | 'timeoutMs'>): Promise<ExecResult>;
  readonly isClosed: boolean;
};

const END_MARKER_PATTERN = /__AGENT_DEVICE_VEGA_END_(\d+)__ (\d+)\n/;

/** The exit code a command reports when the shell closed or was killed before it finished. */
const CLOSED_SHELL_EXIT_CODE = 255;

type PendingCommand = Readonly<{ settle: (result: ExecResult) => void }>;

export function openVegaDeviceShell(
  vdaExecutable: string,
  deviceId: string,
  env?: NodeJS.ProcessEnv,
): VegaDeviceShell {
  const { child, wait } = runCmdBackground(vdaExecutable, ['-s', deviceId, 'shell'], {
    ...(env ? { env } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
    captureOutput: false,
  });
  // why: the shell's end is handled through the child's events below; its exit status must not reach the daemon as an unhandled rejection
  wait.catch(() => undefined);
  const pending: PendingCommand[] = [];
  let buffered = '';
  let nextId = 0;
  let isClosed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const closeWith = (stderr: string): void => {
    isClosed = true;
    for (const command of pending.splice(0)) {
      command.settle({ stdout: buffered, stderr, exitCode: CLOSED_SHELL_EXIT_CODE });
    }
    buffered = '';
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffered += chunk;
    for (
      let match = END_MARKER_PATTERN.exec(buffered);
      match;
      match = END_MARKER_PATTERN.exec(buffered)
    ) {
      const stdout = buffered.slice(0, match.index);
      buffered = buffered.slice(match.index + match[0].length);
      const command = pending.shift();
      command?.settle({ stdout, stderr: '', exitCode: Number(match[2]) });
    }
  });
  child.stdin?.on('error', () => closeWith('vda shell input closed'));
  child.on('error', (error) => closeWith(error.message));
  child.on('exit', () => closeWith('vda shell exited'));
  child.unref();

  // why: the developer-mode shell greets with a banner; a first marker swallows it before any caller's command
  pending.push({ settle: () => undefined });
  child.stdin?.write(`echo __AGENT_DEVICE_VEGA_END_${nextId++}__ 0\n`);

  // why: partial output is left out because an interactive shell echoes the line it was given, which may be typed text
  const timeoutError = (command: string, timeoutMs: number): Error =>
    createCommandTimeoutError(
      vdaExecutable,
      command,
      ['-s', deviceId, 'shell'],
      timeoutMs,
      CLOSED_SHELL_EXIT_CODE,
      '',
      '',
    );

  // why: cancellation and the deadline are watched from the call, not from when the queue releases it, because earlier work can outlive both
  const run = (command: string, options?: Pick<ExecOptions, 'signal' | 'timeoutMs'>) => {
    const running = new Promise<ExecResult>((resolve, reject) => {
      let isWritten = false;
      let isQueued = true;
      let isSettled = false;
      const entry: PendingCommand = {
        // why: a command still queued when the shell ended never reached the device, so the output the
        // shell had buffered belongs to an earlier command, not to this one
        settle: (result) =>
          settle(
            isWritten
              ? result
              : { stdout: '', stderr: 'vda shell closed', exitCode: CLOSED_SHELL_EXIT_CODE },
          ),
      };
      const removeFromQueue = (): void => {
        isQueued = false;
        const slot = pending.indexOf(entry);
        if (slot >= 0) pending.splice(slot, 1);
      };
      const stopWatching = (): void => {
        options?.signal?.removeEventListener('abort', onAbort);
        if (deadline !== undefined) clearTimeout(deadline);
      };
      const settle = (result: ExecResult): void => {
        if (isSettled) return;
        isSettled = true;
        if (isQueued) removeFromQueue();
        stopWatching();
        resolve(result);
      };
      const rejectWith = (error: Error, reason: string, wasWritten: boolean): void => {
        if (isSettled) return;
        isSettled = true;
        if (isQueued) removeFromQueue();
        stopWatching();
        reject(error);
        // why: a command cannot be cancelled inside the shell, so ending it ends the shell; the next
        // call opens a new one. A command still queued never reached the device and needs no kill.
        if (wasWritten) {
          closeWith(reason);
          child.kill();
        }
      };
      function onAbort(): void {
        rejectWith(createRequestCanceledError(), 'vda shell command aborted', isWritten);
      }
      const deadline =
        options?.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              rejectWith(
                timeoutError(command, options.timeoutMs!),
                'vda shell command timed out',
                isWritten,
              );
            }, options.timeoutMs);
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      if (options?.signal?.aborted) {
        rejectWith(createRequestCanceledError(), 'vda shell command aborted', false);
        return;
      }
      if (isClosed) {
        resolve({ stdout: '', stderr: 'vda shell closed', exitCode: CLOSED_SHELL_EXIT_CODE });
        return;
      }
      pending.push(entry);
      queue.then(() => {
        if (!isQueued) return;
        if (isClosed) {
          settle({ stdout: '', stderr: 'vda shell closed', exitCode: CLOSED_SHELL_EXIT_CODE });
          return;
        }
        isWritten = true;
        const id = nextId++;
        child.stdin?.write(`${command} 2>/dev/null; echo __AGENT_DEVICE_VEGA_END_${id}__ $?\n`);
      });
    });
    // why: the shell takes one command at a time, so the next waits for this one's answer, not merely
    // for its write — two markers in flight would attribute one command's output to the other
    queue = running.catch(() => undefined);
    return running;
  };

  return {
    run,
    get isClosed() {
      return isClosed;
    },
  };
}
