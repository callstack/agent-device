import {
  runCmdBackground,
  type ExecOptions,
  type ExecResult,
} from '@agent-device/host-kit/command';
import { createRequestCanceledError } from '@agent-device/kernel/errors';

/**
 * One `vda -s <device> shell` kept open per device. A `vega device run-cmd` call starts the Vega CLI
 * each time, about 1.2 s; a command written to an open shell returns in a few milliseconds. The
 * device command's stderr is discarded; a result's stderr only ever names why the shell closed.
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

  const runNow = (command: string, options?: Pick<ExecOptions, 'signal' | 'timeoutMs'>) =>
    new Promise<ExecResult>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(createRequestCanceledError());
        return;
      }
      if (isClosed) {
        resolve({ stdout: '', stderr: 'vda shell closed', exitCode: CLOSED_SHELL_EXIT_CODE });
        return;
      }
      const id = nextId++;
      // why: a command cannot be cancelled inside the shell, so ending it ends the shell; the next call opens a new one
      const kill = (reason: string) => {
        closeWith(reason);
        child.kill();
      };
      const abort = () => {
        reject(createRequestCanceledError());
        kill('vda shell command aborted');
      };
      const timer =
        options?.timeoutMs === undefined
          ? undefined
          : setTimeout(() => kill('vda shell command timed out'), options.timeoutMs);
      options?.signal?.addEventListener('abort', abort, { once: true });
      pending.push({
        settle: (result) => {
          if (timer) clearTimeout(timer);
          options?.signal?.removeEventListener('abort', abort);
          resolve(result);
        },
      });
      child.stdin?.write(`${command} 2>/dev/null; echo __AGENT_DEVICE_VEGA_END_${id}__ $?\n`);
    });

  return {
    run: (command, options) => {
      const result = queue.then(() => runNow(command, options));
      queue = result.catch(() => undefined);
      return result;
    },
    get isClosed() {
      return isClosed;
    },
  };
}
