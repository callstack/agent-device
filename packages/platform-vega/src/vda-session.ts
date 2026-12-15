import type { PlatformInteractiveProcess } from 'agent-device/plugins';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import type { VegaCommandOptions, VegaCommandResult } from './command-host.ts';

/**
 * One `vda -s <serial> shell` kept open for a device. A one-shot `vda shell` pays a process start and a device
 * login per command; a command written to an open shell answers in milliseconds. Commands run one at a time,
 * each followed by a numbered end marker that carries its exit code.
 */
export type VdaShellSession = Readonly<{
  /** Answers `VDA_SHELL_NOT_SENT` when the shell closed before the command was written to it. */
  run(
    command: string,
    options?: VegaCommandOptions,
  ): Promise<VegaCommandResult | typeof VDA_SHELL_NOT_SENT>;
}>;

/** A command that never reached the shell, which closed first: it is safe to run again on a new shell. */
export const VDA_SHELL_NOT_SENT = Symbol('vda-shell-not-sent');

/** Why a shell closed: by itself, or because a command was cancelled or ran out of time. */
export type VdaShellCloseReason = 'exited' | 'aborted' | 'timed-out';

// The lookahead waits for the marker's line end, so an exit code split across two chunks is not read short.
const END_MARKER_PATTERN = /^__AGENT_DEVICE_VEGA_END_(\d+)__ (\d+)\r?(?=\n)/m;

/** The exit code a command reports when the shell closed or was killed before it answered. */
export const VDA_SHELL_CLOSED_EXIT_CODE = 255;

type Pending = Readonly<{ id: number; settle: (result: VegaCommandResult) => void }>;

export function openVdaShellSession(
  shell: PlatformInteractiveProcess,
  onClosed: (reason: VdaShellCloseReason) => void,
): VdaShellSession {
  const pending: Pending[] = [];
  let buffered = '';
  let nextId = 0;
  let isClosed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const closeWith = (reason: VdaShellCloseReason, stderr: string): void => {
    if (isClosed) return;
    isClosed = true;
    onClosed(reason);
    for (const command of pending.splice(0)) {
      command.settle({ stdout: '', stderr, exitCode: VDA_SHELL_CLOSED_EXIT_CODE });
    }
    shell.terminate();
  };

  shell.onStdout((chunk) => {
    buffered += chunk;
    for (
      let match = END_MARKER_PATTERN.exec(buffered);
      match;
      match = END_MARKER_PATTERN.exec(buffered)
    ) {
      const stdout = buffered.slice(0, match.index).replace(/\r?\n$/, '');
      buffered = buffered.slice(match.index + match[0].length).replace(/^\r?\n/, '');
      const index = pending.findIndex(({ id }) => id === Number(match![1]));
      if (index >= 0)
        pending.splice(index, 1)[0]!.settle({ stdout, stderr: '', exitCode: Number(match[2]) });
    }
  });
  void shell.exited.then(() => closeWith('exited', 'vda shell exited'));

  const write = (id: number, command: string) =>
    shell.write(
      `${command} 2>/dev/null; status=$?; echo; echo __AGENT_DEVICE_VEGA_END_${id}__ $status\n`,
    );

  // The developer-mode shell greets with a banner, which a first marker swallows before any caller's command.
  const greeting = nextId++;
  pending.push({ id: greeting, settle: () => undefined });
  write(greeting, 'true');

  const runNow = (command: string, options: VegaCommandOptions = {}) =>
    new Promise<VegaCommandResult | typeof VDA_SHELL_NOT_SENT>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(createRequestCanceledError());
        return;
      }
      if (isClosed) {
        resolve(VDA_SHELL_NOT_SENT);
        return;
      }
      const id = nextId++;
      // A command cannot be stopped inside the shell, so ending it ends the shell; the next call opens a new one.
      const abort = () => {
        reject(createRequestCanceledError());
        closeWith('aborted', 'vda shell command aborted');
      };
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(
              () => closeWith('timed-out', 'vda shell command timed out'),
              options.timeoutMs,
            );
      options.signal?.addEventListener('abort', abort, { once: true });
      pending.push({
        id,
        settle: (result) => {
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
          resolve(result);
        },
      });
      write(id, command);
    });

  return {
    run: (command, options) => {
      const result = queue.then(() => runNow(command, options));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
