import type { VegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  requireExecSuccess,
  runCmd,
  type ExecOptions,
  type ExecResult,
} from '@agent-device/host-kit/command';
import { openVegaDeviceShell, type VegaDeviceShell } from './device-shell.ts';
import { noteSelectPressed } from './read-after-select.ts';
import { createVdaTargetResolver, type VdaTarget, type VdaTargetResolver } from './vda-target.ts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import { createVegaExecutableHostFromEnv, resolveVegaExecutable } from './vega-executable.ts';

export type VegaToolProvider = {
  isAvailable(): Promise<boolean>;
  version(options?: ExecOptions): Promise<ExecResult>;
  listDevices(options?: ExecOptions): Promise<ExecResult>;
  checkConnected(deviceId: string, options?: ExecOptions): Promise<ExecResult>;
  launchApp(deviceId: string, appName: string, options?: ExecOptions): Promise<ExecResult>;
  terminateApp(deviceId: string, appName: string, options?: ExecOptions): Promise<ExecResult>;
  pressRemote(
    deviceId: string,
    key: VegaTvRemoteKey,
    durationMs?: number,
    options?: ExecOptions,
  ): Promise<ExecResult>;
  /**
   * Deletes backwards from the caret, `repeat` times, in one device command. `KEY_DELETE` is a keyboard key, not
   * a remote button, and this inputd build rejects the repeat count its own help lists, so the repeat is a loop.
   */
  pressDelete(deviceId: string, repeat: number, options?: ExecOptions): Promise<ExecResult>;
  /** Posts one JSON-RPC request to the device's Automation Toolkit; stdout carries its reply. */
  callToolkit(deviceId: string, request: string, options?: ExecOptions): Promise<ExecResult>;
  /** Types into the focused field; `send_text` types lower case unless Shift is held. */
  sendText(
    deviceId: string,
    text: string,
    input: Readonly<{ holdShift: boolean; intervalMs?: number }>,
    options?: ExecOptions,
  ): Promise<ExecResult>;
  touch(
    deviceId: string,
    point: Readonly<{ x: number; y: number }>,
    options?: ExecOptions,
  ): Promise<ExecResult>;
};

/**
 * `carriesText` marks a command holding typed text: it refuses `vega device run-cmd`, whose `--command`
 * argument other processes on the host can read, and its failure does not echo the command.
 */
export type VegaDeviceCommandOptions = ExecOptions & { carriesText?: boolean };

export type VegaCliAdapter = {
  run(args: string[], options?: ExecOptions): Promise<ExecResult>;
  /** Runs one shell command on the device: over a persistent `vda` shell, or `vega device run-cmd`. */
  runOnDevice(
    deviceId: string,
    command: string,
    options?: VegaDeviceCommandOptions,
  ): Promise<ExecResult>;
  isAvailable(): Promise<boolean>;
};

/** Why text entry refuses the Vega CLI route. */
const VEGA_TEXT_ROUTE_REASONS = {
  // No `vda` shell reaches the device, and `vega device run-cmd` would put the text in a host process argument.
  textNeedsVdaShell: { reason: 'vega-text-needs-vda-shell' },
  // The device refused the text. The command's own output is not reported: it echoes the text back.
  textEntryFailed: { reason: 'vega-text-entry-failed' },
} as const satisfies ReasonTable<'Vega text entry'>;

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

/** inputd-cli's own default holds a key ~340 ms; a navigation press needs no more than this. */
const REMOTE_PRESS_HOLD_MS = 40;

/**
 * On the Vega Virtual Device a briefly held Select sends the app to the background instead of activating the
 * focused item, and inputd's own default hold is not applied in a non-interactive shell, so Select is held as
 * long as inputd holds it by default.
 */
const SELECT_HOLD_MS = 350;

function holdFor(key: VegaTvRemoteKey, durationMs: number | undefined): number {
  return durationMs ?? (key === 'KEY_ENTER' ? SELECT_HOLD_MS : REMOTE_PRESS_HOLD_MS);
}

/**
 * The Automation Toolkit is a system service on every Vega device that listens only on the device
 * itself, so each JSON-RPC call is a `curl` run in the device shell.
 */
const TOOLKIT_URL = 'http://127.0.0.1:8383';
const TOOLKIT_TIMEOUT_SECONDS = 20;

function quoteForDeviceShell(text: string): string {
  return `'${text.replaceAll("'", String.raw`'\''`)}'`;
}

// The daemon builds an adapter per command, so resolvers and shells are shared across adapters of one host.
const sharedVdaTargetResolvers = new Map<string, VdaTargetResolver>();
const sharedDeviceShells = new Map<string, VegaDeviceShell>();

// `vda` is adb underneath, so the adb server selectors belong in the key beside the PATH that found `vda`.
function toolchainKey(env: NodeJS.ProcessEnv | undefined): string {
  return [
    env?.['PATH'] ?? '',
    env?.['ADB_SERVER_SOCKET'] ?? '',
    env?.['ANDROID_ADB_SERVER_ADDRESS'] ?? '',
    env?.['ANDROID_ADB_SERVER_PORT'] ?? '',
  ].join('\0');
}

/**
 * Builds the local CLI adapter for one host. It resolves the vega executable through the one
 * resolver (#3794), deriving PATH and home from that host's environment, and memoizes the answer
 * on this adapter instance, so a second runtime with a different host never runs the first
 * runtime's binary. A refusal is not memoized; only a found executable is, so a later install
 * still resolves.
 */
export function createLocalVegaCliAdapter(host: HostEnvironment): VegaCliAdapter {
  const executableHost = createVegaExecutableHostFromEnv(host.env);
  let resolvedExecutable: string | undefined;
  const resolveCliExecutable = async (): Promise<string | undefined> => {
    if (resolvedExecutable) return resolvedExecutable;
    resolvedExecutable = await resolveVegaExecutable(executableHost);
    return resolvedExecutable;
  };
  const run: VegaCliAdapter['run'] = async (args, options) =>
    await runCmd((await resolveCliExecutable()) ?? 'vega', args, options);
  const toolchain = toolchainKey(host.env);
  const vdaTargetsFor = async (): Promise<VdaTargetResolver> => {
    const key = `${(await resolveCliExecutable()) ?? 'vega'}\0${toolchain}`;
    let resolver = sharedVdaTargetResolvers.get(key);
    if (!resolver) {
      resolver = createVdaTargetResolver(run, host.env);
      sharedVdaTargetResolvers.set(key, resolver);
    }
    return resolver;
  };
  const shellKey = ({ vda, serial }: VdaTarget) => `${vda}\0${toolchain}\0${serial}`;
  const targetFor = async (deviceId: string, signal: AbortSignal | undefined) => {
    const vdaTargets = await vdaTargetsFor();
    const target = await vdaTargets.resolve(deviceId, signal);
    if (!target || !sharedDeviceShells.get(shellKey(target))?.isClosed) return target;
    // why: a shell that closed may mean the emulator restarted on another port, so its serial is looked up again
    vdaTargets.forget(deviceId);
    return await vdaTargets.resolve(deviceId, signal);
  };
  const shellFor = (target: VdaTarget): VegaDeviceShell => {
    const open = sharedDeviceShells.get(shellKey(target));
    if (open && !open.isClosed) return open;
    const shell = openVegaDeviceShell(target.vda, target.serial, host.env);
    sharedDeviceShells.set(shellKey(target), shell);
    return shell;
  };
  return {
    run,
    runOnDevice: async (deviceId, command, { carriesText = false, ...options } = {}) => {
      const target = await targetFor(deviceId, options.signal);
      if (!target) {
        if (carriesText) throw textNeedsVdaShellError(deviceId);
        return await run(
          ['device', 'run-cmd', '--device', deviceId, '--command', command],
          options,
        );
      }
      const result = await shellFor(target).run(command, options);
      if (carriesText && result.exitCode !== 0) {
        // why: an interactive shell echoes the line it was given, so a failed text command's stdout names the
        // typed text; allowFailure cannot be honored here, because the caller that reports the failure puts
        // stdout and stderr into the error details
        throw new AppError('COMMAND_FAILED', 'Vega text entry failed', {
          reason: VEGA_TEXT_ROUTE_REASONS.textEntryFailed.reason,
          deviceId,
          exitCode: result.exitCode,
        });
      }
      return options.allowFailure === true
        ? result
        : requireExecSuccess(result, `Vega device command failed: ${command}`);
    },
    isAvailable: async () => Boolean(await resolveCliExecutable()),
  };
}

/**
 * The scope default for callers that name no host. Every composed route (the plugin interactor
 * wrapper, doctor's host-bound adapter) enters its own host-bound provider before a command
 * runs, so reaching this default means the caller forgot to bind one — refuse instead of reading
 * an ambient environment (#3794).
 */
/** Why this tool provider refuses when its CLI adapter was never bound to a host. */
const VEGA_TOOL_PROVIDER_REFUSAL_REASONS = {
  // A Vega CLI call reached the scope default: no caller composed a host-bound adapter first.
  adapterHostUnbound: { reason: 'vega-adapter-host-unbound' },
} as const satisfies ReasonTable<'Vega CLI adapter'>;

function unboundVegaCliAdapter(): VegaCliAdapter {
  const refuse = async (): Promise<never> => {
    throw new AppError('COMMAND_FAILED', 'The Vega CLI adapter is not bound to a host.', {
      reason: VEGA_TOOL_PROVIDER_REFUSAL_REASONS.adapterHostUnbound.reason,
    });
  };
  return { run: refuse, runOnDevice: refuse, isAvailable: refuse };
}

const localVegaToolProvider = createLocalVegaToolProvider(unboundVegaCliAdapter());
const vegaToolProviderScope = createScopedProvider(localVegaToolProvider);

export function createLocalVegaToolProvider(adapter: VegaCliAdapter): VegaToolProvider {
  return {
    isAvailable: async () => await adapter.isAvailable(),
    version: async (options) => await adapter.run(['--version'], options),
    listDevices: async (options) => await adapter.run(['device', 'list'], options),
    checkConnected: async (deviceId, options) =>
      await adapter.run(['device', 'is-connected', '--device', deviceId], options),
    launchApp: async (deviceId, appName, options) =>
      await adapter.run(
        ['device', 'launch-app', '--device', deviceId, '--appName', appName],
        options,
      ),
    terminateApp: async (deviceId, appName, options) =>
      await adapter.run(
        ['device', 'terminate-app', '--device', deviceId, '--appName', appName],
        options,
      ),
    pressRemote: async (deviceId, key, durationMs, options) => {
      const sentAt = Date.now();
      const result = await adapter.runOnDevice(
        deviceId,
        `inputd-cli button_press ${key} --holdDuration ${holdFor(key, durationMs)}`,
        options,
      );
      if (key === 'KEY_ENTER') noteSelectPressed(deviceId, { sentAt, releasedAt: Date.now() });
      return result;
    },
    pressDelete: async (deviceId, repeat, options) =>
      await adapter.runOnDevice(
        deviceId,
        `for i in $(seq 1 ${repeat}); do inputd-cli button_press KEY_DELETE; done`,
        options,
      ),
    callToolkit: async (deviceId, request, options) =>
      await adapter.runOnDevice(
        deviceId,
        `curl -s -m ${TOOLKIT_TIMEOUT_SECONDS} -X POST ${TOOLKIT_URL} -d ${quoteForDeviceShell(request)}`,
        options,
      ),
    sendText: async (deviceId, text, { holdShift, intervalMs }, options) =>
      await adapter.runOnDevice(
        deviceId,
        [
          'inputd-cli send_text',
          quoteForDeviceShell(text),
          ...(holdShift ? ['--holdShift'] : []),
          ...(intervalMs === undefined ? [] : ['--interval', String(intervalMs)]),
        ].join(' '),
        { ...options, carriesText: true },
      ),
    touch: async (deviceId, { x, y }, options) =>
      await adapter.runOnDevice(deviceId, `inputd-cli touch ${x} ${y}`, options),
  };
}

export function resolveVegaToolProvider(provider?: VegaToolProvider): VegaToolProvider {
  return vegaToolProviderScope.resolve(provider);
}

export function hasScopedVegaToolProvider(): boolean {
  return vegaToolProviderScope.hasScope();
}

export async function withVegaToolProvider<T>(
  provider: VegaToolProvider | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return await vegaToolProviderScope.run(provider, fn);
}
