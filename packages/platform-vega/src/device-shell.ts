import { AppError, requireCommandSuccess, type ReasonTable } from '@agent-device/kernel/errors';
import type { VegaCommandOptions, VegaCommandResult } from './command-host.ts';
import {
  createVdaTargetResolver,
  type VdaLookupHost,
  type VdaTarget,
  type VdaTargetResolver,
} from './vda-target.ts';

/**
 * `carriesText` marks a command holding typed text: it refuses `vega device run-cmd`, whose `--command`
 * argument other processes on the host can read, and its failure does not echo the command.
 */
export type VegaDeviceCommandOptions = VegaCommandOptions & Readonly<{ carriesText?: boolean }>;

/**
 * Runs shell commands on a Vega device. Each command is one `vda -s <serial> shell` call that reads the
 * command from stdin, so typed text never appears in a host process argument. A device `vda` cannot
 * reach keeps the slower `vega device run-cmd`, which refuses text.
 */
export type VegaDeviceShell = Readonly<{
  run(
    deviceId: string,
    command: string,
    options?: VegaDeviceCommandOptions,
  ): Promise<VegaCommandResult>;
  /** Refuses with `vega-text-needs-vda-shell` when no `vda` shell reaches the device. */
  requireTextRoute(deviceId: string, options?: VegaCommandOptions): Promise<void>;
}>;

const VEGA_TEXT_ROUTE_REASONS = {
  // No `vda` shell reaches the device, and `vega device run-cmd` would put the text in a host process argument.
  textNeedsVdaShell: { reason: 'vega-text-needs-vda-shell' },
  // The device refused the text. The command's own output is not reported: it can name the typed text.
  textEntryFailed: { reason: 'vega-text-entry-failed' },
} as const satisfies ReasonTable<'Vega text entry'>;

const START_MARKER = '__AGENT_DEVICE_VEGA_START__';
// why: anchored to whole lines, so a shell that echoes its input never matches the echoed command
const START_MARKER_PATTERN = new RegExp(`^${START_MARKER}\\r?\\n`, 'm');
const END_MARKER_PATTERN = /^__AGENT_DEVICE_VEGA_END__ (\d+)\r?$/m;

/** The exit code a command reports when `vda` ended before the device shell answered. */
const SHELL_UNANSWERED_EXIT_CODE = 255;

export function createVegaDeviceShell(host: VdaLookupHost): VegaDeviceShell {
  const targets: VdaTargetResolver = createVdaTargetResolver(host);

  const runOverVda = async (
    deviceId: string,
    target: VdaTarget,
    command: string,
    options: VegaCommandOptions,
  ): Promise<VegaCommandResult> => {
    // why: the developer-mode shell greets with a banner, so the command's output is read between two markers
    const result = await host.runVda(target.vda, ['-s', target.serial, 'shell'], {
      ...options,
      allowFailure: true,
      stdin: `echo ${START_MARKER}\n${command} 2>/dev/null; echo __AGENT_DEVICE_VEGA_END__ $?\nexit\n`,
    });
    const answer = readMarkedAnswer(result.stdout);
    if (answer) return answer;
    // why: an unanswered shell may mean the emulator restarted on another port, so its serial is looked up again
    targets.forget(deviceId);
    return { stdout: '', stderr: result.stderr, exitCode: SHELL_UNANSWERED_EXIT_CODE };
  };

  return Object.freeze({
    run: async (deviceId, command, { carriesText = false, ...options } = {}) => {
      const target = await targets.resolve(deviceId, options.signal);
      if (!target) {
        if (carriesText) throw textNeedsVdaShellError(deviceId);
        return await host.commands.run(
          ['device', 'run-cmd', '--device', deviceId, '--command', command],
          options,
        );
      }
      const result = await runOverVda(deviceId, target, command, options);
      if (carriesText && result.exitCode !== 0) {
        // why: allowFailure cannot be honored here, because the caller that reports a failure puts stdout and
        // stderr into the error details, and those can name the typed text
        throw new AppError('COMMAND_FAILED', 'Vega text entry failed', {
          reason: VEGA_TEXT_ROUTE_REASONS.textEntryFailed.reason,
          deviceId,
          exitCode: result.exitCode,
        });
      }
      return options.allowFailure === true
        ? result
        : requireCommandSuccess(result, `Vega device command failed: ${command}`);
    },
    requireTextRoute: async (deviceId, options) => {
      if (!(await targets.resolve(deviceId, options?.signal))) {
        throw textNeedsVdaShellError(deviceId);
      }
    },
  });
}

function readMarkedAnswer(stdout: string): VegaCommandResult | undefined {
  const start = START_MARKER_PATTERN.exec(stdout);
  if (!start) return undefined;
  const body = stdout.slice(start.index + start[0].length);
  const end = END_MARKER_PATTERN.exec(body);
  if (!end) return undefined;
  return { stdout: body.slice(0, end.index), stderr: '', exitCode: Number(end[1]) };
}

function textNeedsVdaShellError(deviceId: string): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    'Text entry on this Vega device needs a vda shell, and none reaches it.',
    {
      reason: VEGA_TEXT_ROUTE_REASONS.textNeedsVdaShell.reason,
      deviceId,
      hint: 'Install the Vega SDK so `vega which vda` finds vda, and connect the device with vda connect.',
    },
  );
}
