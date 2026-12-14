import { AppError, requireCommandSuccess, type ReasonTable } from '@agent-device/kernel/errors';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import type { VegaCommandOptions, VegaCommandResult } from './command-host.ts';
import { memoizeUntilRejected } from './memo.ts';
import {
  openVdaShellSession,
  VDA_SHELL_CLOSED_EXIT_CODE,
  VDA_SHELL_NOT_SENT,
  type VdaShellSession,
} from './vda-session.ts';
import {
  createVdaTargetResolver,
  type VdaLookupHost,
  type VdaTarget,
  type VdaTargetResolver,
} from './vda-target.ts';

/** `carriesText` marks a command holding typed text: its failure does not echo the command or its output. */
export type VegaDeviceCommandOptions = VegaCommandOptions & Readonly<{ carriesText?: boolean }>;

/**
 * Runs shell commands on a Vega device over one `vda -s <serial> shell` kept open per device. Commands are
 * written to its stdin, so typed text never appears in a host process argument. A device no `vda` shell
 * reaches refuses before anything is sent.
 */
export type VegaDeviceShell = Readonly<{
  run(
    deviceId: string,
    command: string,
    options?: VegaDeviceCommandOptions,
  ): Promise<VegaCommandResult>;
  /** The host port `vda forward` maps to the device's Automation Toolkit, forwarded once per device. */
  toolkitPort(deviceId: string, signal?: AbortSignal): Promise<number>;
  /** Drops a device's forward, so the next call forwards again: `vda` may have restarted. */
  forgetToolkitPort(deviceId: string): void;
  /**
   * The device-and-app surfaces whose focused field took a fill itself, with no keyboard dialog. Kept for the
   * plugin's life, since each request scopes a fresh tool provider.
   */
  surfacesWithoutKeyboardDialog: Set<string>;
}>;

const VEGA_TEXT_ENTRY_REASONS = {
  // The text-entry command exited nonzero. Its own output is not reported: it can name the typed text.
  textEntryFailed: { reason: 'vega-text-entry-failed' },
} as const satisfies ReasonTable<'Vega text entry'>;

/** The Automation Toolkit listens only on the device itself, on this port. */
const TOOLKIT_DEVICE_PORT = 8383;
const FORWARD_TIMEOUT_MS = 20_000;

export function createVegaDeviceShell(host: VdaLookupHost): VegaDeviceShell {
  const targets: VdaTargetResolver = createVdaTargetResolver(host);
  const toolkitPorts = new Map<string, Promise<number>>();

  const forwardToolkit = async (deviceId: string): Promise<number> => {
    const target = await targets.resolve(deviceId);
    const result = requireCommandSuccess(
      await host.runVda(
        target.vda,
        ['-s', target.serial, 'forward', 'tcp:0', `tcp:${TOOLKIT_DEVICE_PORT}`],
        { allowFailure: true, timeoutMs: FORWARD_TIMEOUT_MS },
      ),
      `Failed to forward the Vega Automation Toolkit port for ${deviceId}`,
      { deviceId },
    );
    const port = Number(result.stdout.trim().split(/\s+/).at(-1));
    if (!Number.isInteger(port) || port <= 0) {
      throw new AppError('COMMAND_FAILED', 'vda forward answered no host port', {
        deviceId,
        stdout: result.stdout,
      });
    }
    return port;
  };

  const sessions = new Map<string, Promise<VdaShellSession>>();
  const sessionFor = (deviceId: string, target: VdaTarget): Promise<VdaShellSession> =>
    memoizeUntilRejected(sessions, deviceId, async () =>
      openVdaShellSession(
        await host.openVda(target.vda, ['-s', target.serial, 'shell']),
        (reason) => {
          sessions.delete(deviceId);
          // A shell that ended by itself may mean the emulator restarted on another port, so its serial is looked
          // up again; one closed over a cancel or timeout is just reopened.
          if (reason === 'exited') targets.forget(deviceId);
        },
      ),
    );

  // A command queued behind one that closed the shell was never sent, so it runs once more on a new shell.
  const runOverVda = async (
    deviceId: string,
    command: string,
    options: VegaCommandOptions,
  ): Promise<VegaCommandResult> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const target = await targets.resolve(deviceId, options.signal);
      const result = await (await sessionFor(deviceId, target)).run(command, options);
      if (result !== VDA_SHELL_NOT_SENT) return result;
    }
    return { stdout: '', stderr: 'vda shell closed', exitCode: VDA_SHELL_CLOSED_EXIT_CODE };
  };

  return Object.freeze({
    run: async (deviceId, command, { carriesText = false, ...options } = {}) => {
      const result = await runOverVda(deviceId, command, options);
      if (carriesText && result.exitCode !== 0) {
        // `allowFailure` cannot be honored here, because the caller that reports a failure puts stdout and
        // stderr into the error details, and those can name the typed text
        throw new AppError('COMMAND_FAILED', 'Vega text entry failed', {
          reason: VEGA_TEXT_ENTRY_REASONS.textEntryFailed.reason,
          deviceId,
          exitCode: result.exitCode,
        });
      }
      return options.allowFailure === true
        ? result
        : requireCommandSuccess(result, `Vega device command failed: ${command}`);
    },
    // The forward is shared by every caller for the device, so no single caller's signal can cancel it.
    toolkitPort: async (deviceId, signal) =>
      await awaitWithSignal(
        memoizeUntilRejected(toolkitPorts, deviceId, async () => await forwardToolkit(deviceId)),
        signal,
      ),
    forgetToolkitPort: (deviceId) => {
      toolkitPorts.delete(deviceId);
    },
    surfacesWithoutKeyboardDialog: new Set<string>(),
  });
}
