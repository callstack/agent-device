import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  coerceExecResult,
  requireExecSuccess,
  runCmd,
  runCmdBackground,
  runCmdStreaming,
  whichCmd,
  boundCommandHost,
  commandDeveloperDir,
  type ExecBackgroundOptions,
  type ExecBackgroundResult,
  type ExecOptions,
  type ExecResult,
  commandHostEnvironment,
} from '@agent-device/host-kit/command';
import type {
  ScopedSimctlArgs,
  ScopedSimctlCommand,
} from '@agent-device/contracts/platform-runtime-host';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import type {
  AppleMacOsHelperProvider,
  AppleMacOsHostProvider,
  ApplePlistProvider,
  AppleSimctlToolProvider,
  AppleSimulatorFileCopy,
  AppleSimulatorContainerRequest,
  AppleSimulatorContainer,
  AppleSimulatorAppInfoRequest,
  SimulatorAppListOptions,
  SimulatorAppListRead,
  AppleToolAvailabilityChecker,
  AppleToolCommandExecutor,
  AppleToolExecOptions,
  AppleXcrunToolProvider,
} from './tool-provider-types.ts';
import type { ReasonTable } from '@agent-device/kernel/errors';

export type {
  AppleMacOsHelperProvider,
  AppleMacOsHostProvider,
  ApplePlistProvider,
  AppleToolAvailabilityChecker,
  AppleToolCommandExecutor,
  AppleToolExecOptions,
  AppleToolSubcommandExecutor,
  AppleXcrunToolProvider,
} from './tool-provider-types.ts';

export type { ScopedSimctlCommand };

export function simctlCommand(args: ScopedSimctlArgs): ScopedSimctlCommand {
  return Object.freeze(['simctl', ...args] as const) as ScopedSimctlCommand;
}

async function runSimctlCommand(
  runCommand: AppleToolCommandExecutor,
  args: ScopedSimctlArgs,
  options?: AppleToolExecOptions,
): Promise<ExecResult> {
  return await runCommand('xcrun', [...simctlCommand(args)], options);
}

/** The first unindented simctl error header; diagnostic lines can precede it on stderr. */
const SIMCTL_ERROR_HEADER =
  /^An error was encountered processing the command \(domain=([^,]+), code=(-?\d+)\):[\t ]*(?:\r?\n|$)/m;

/** macOS ETIMEDOUT in simctl's protocol, classified only by this local adapter. */
const SIMCTL_SCREENSHOT_TIMEOUT_DOMAIN = 'NSPOSIXErrorDomain';
const SIMCTL_SCREENSHOT_TIMEOUT_CODE = 60;

/** Retry and the runner fallback read `screenshotTimeout`. */
export const SIMCTL_REASONS = {
  // `simctl io screenshot` timed out (ETIMEDOUT) on the simulator.
  screenshotTimeout: { reason: 'simulator-screenshot-timeout' },
} as const satisfies ReasonTable<'screenshot'>;

/** Screenshot options follow `io <udid> screenshot`; a simulator-set prefix precedes it. */
function isSimctlScreenshotArgs(args: ScopedSimctlArgs): boolean {
  const unscoped = args[0] === '--set' ? args.slice(2) : args;
  return unscoped[0] === 'io' && unscoped[2] === 'screenshot';
}

/**
 * Streams stdout through a tail, so a long history read never holds more than `maxChars` of it,
 * and returns the newest whole lines within that budget. Stderr is discarded: a caller that caps
 * stdout reads the exit code alone.
 */
async function runCmdKeepingStdoutTail(
  commandArgs: readonly string[],
  options: AppleToolExecOptions,
  maxChars: number,
): Promise<ExecResult> {
  // One extra character shows whether the cut fell on a line boundary.
  let tail = '';
  const result = await runCmdStreaming('xcrun', commandArgs, {
    ...options,
    captureOutput: false,
    onStdoutChunk: (chunk) => {
      tail = (tail + chunk).slice(-(maxChars + 1));
    },
  });
  return { ...result, stdout: keepWholeLines(tail, maxChars), stderr: '' };
}

/** A tail longer than `maxChars` was cut; its first line is partial unless the cut ended a line. */
function keepWholeLines(tail: string, maxChars: number): string {
  if (tail.length <= maxChars) return tail;
  const kept = tail.slice(1);
  if (tail.startsWith('\n')) return kept;
  const firstNewline = kept.indexOf('\n');
  return firstNewline === -1 ? '' : kept.slice(firstNewline + 1);
}

type SimctlLaunchEnvironment = Pick<ExecOptions, 'env' | 'envOverrides'>;

/** Whether `commandDeveloperDir` names the selection that a child with these options receives. */
function hostSelectsXcode(options: SimctlLaunchEnvironment | undefined): boolean {
  const host = boundCommandHost();
  if (!host) return false;
  if (options?.env !== undefined && options.env !== host.env) return false;
  // An override key with an undefined value clears the variable for the child.
  return !Object.hasOwn(options?.envOverrides ?? {}, 'DEVELOPER_DIR');
}

/**
 * The `xcrun` argv for one simctl call. When the selected Xcode's wrapper would only repeat first
 * launch, `xcrun` runs the binary the wrapper execs, with the `DEVELOPER_DIR` the wrapper exports.
 */
async function localSimctlLaunch(
  args: ScopedSimctlArgs,
  options?: SimctlLaunchEnvironment,
): Promise<{ commandArgs: string[]; environment?: Pick<ExecOptions, 'envOverrides'> }> {
  const wrapped = { commandArgs: [...simctlCommand(args)] };
  if (!hostSelectsXcode(options)) return wrapped;
  const { CORE_SIMULATOR_SIMCTL, developerDirWithRedundantFirstLaunch } =
    await import('./simctl-wrapper.ts');
  const developerDir = developerDirWithRedundantFirstLaunch(commandDeveloperDir());
  if (developerDir === undefined) return wrapped;
  return {
    commandArgs: [CORE_SIMULATOR_SIMCTL, ...args],
    environment: { envOverrides: { ...options?.envOverrides, DEVELOPER_DIR: developerDir } },
  };
}

/**
 * Starts a simctl call that outlives its request: a recorder, a log stream or a guest bridge. Under
 * a scoped provider, which owns its simctl, it keeps the wrapper.
 */
export async function startLocalSimctl(
  command: ScopedSimctlCommand,
  options: ExecBackgroundOptions,
): Promise<ExecBackgroundResult> {
  if (hasScopedAppleToolProvider()) return runCmdBackground('xcrun', command, options);
  const { commandArgs, environment } = await localSimctlLaunch(simctlCommandArgs(command), options);
  return runCmdBackground('xcrun', commandArgs, { ...options, ...environment });
}

/** Stamp `simulator-screenshot-timeout`, preserving exec's own timeout evidence. */
async function runLocalSimctlCommand(
  args: ScopedSimctlArgs,
  requestedOptions?: AppleToolExecOptions,
): Promise<ExecResult> {
  const { commandArgs, environment } = await localSimctlLaunch(args, requestedOptions);
  const options: AppleToolExecOptions = { ...requestedOptions, ...environment };
  if (options.allowFailure || !isSimctlScreenshotArgs(args)) {
    return options.maxStdoutChars === undefined
      ? await runCmd('xcrun', commandArgs, options)
      : await runCmdKeepingStdoutTail(commandArgs, options, options.maxStdoutChars);
  }
  const result = await runCmd('xcrun', commandArgs, { ...options, allowFailure: true });
  const header = SIMCTL_ERROR_HEADER.exec(result.stderr);
  const isScreenshotTimeout =
    header?.[1] === SIMCTL_SCREENSHOT_TIMEOUT_DOMAIN &&
    Number(header?.[2]) === SIMCTL_SCREENSHOT_TIMEOUT_CODE;
  return requireExecSuccess(result, `xcrun exited with code ${result.exitCode}`, {
    cmd: 'xcrun',
    args: commandArgs,
    ...(isScreenshotTimeout ? { reason: SIMCTL_REASONS.screenshotTimeout.reason } : {}),
  });
}

function simctlCommandArgs(command: ScopedSimctlCommand): ScopedSimctlArgs {
  return Object.freeze(command.slice(1)) as ScopedSimctlArgs;
}

export type AppleToolProvider = {
  runCommand: AppleToolCommandExecutor;
  simctl: AppleSimctlToolProvider;
  devicectl: AppleXcrunToolProvider;
  macosHelper?: AppleMacOsHelperProvider;
  macosHost?: AppleMacOsHostProvider;
  plist?: ApplePlistProvider;
  /** Hosts without a simctl screenshot transport use the runner's file capture. */
  simulatorScreenshotBackend?: 'runner';
  simulatorFiles: {
    copyToHost(request: AppleSimulatorFileCopy): Promise<void>;
    openContainer(request: AppleSimulatorContainerRequest): Promise<AppleSimulatorContainer | null>;
    stageFile(
      path: string,
      signal?: AbortSignal,
      timeoutMs?: number,
    ): Promise<AsyncDisposable & { path: string }>;
  };
  simulatorApps: {
    list(device: DeviceInfo, options?: SimulatorAppListOptions): Promise<SimulatorAppListRead>;
    readInfoPlist(request: AppleSimulatorAppInfoRequest): Promise<Record<string, unknown> | null>;
  };
  whichCommand: AppleToolAvailabilityChecker;
};

export const APPLE_PLIST_TIMEOUT_MS = 15_000;

const localAppleToolProvider = createLocalAppleToolProvider();

const appleToolProviderScope = createScopedProvider<AppleToolProvider>(
  localAppleToolProvider,
  createLocalAppleToolProvider,
);

export function createLocalAppleToolProvider(
  provider: Partial<AppleToolProvider> = {},
): AppleToolProvider {
  const runCommand = coerceRunCommand(provider.runCommand ?? runCmd);
  const simctl: AppleSimctlToolProvider = {
    run: provider.simctl
      ? coerceRun(provider.simctl.run)
      : provider.runCommand
        ? async (args, options) => await runSimctlCommand(runCommand, args, options)
        : runLocalSimctlCommand,
  };
  const plist = provider.plist ?? {
    readJson: async (plistPath: string, signal?: AbortSignal) =>
      await readPlistJsonWithCommand(runCommand, plistPath, signal),
  };
  const tools = { simctl, runCommand };
  return {
    ...provider,
    simctl,
    runCommand,
    ...(provider.macosHelper ? { macosHelper: { run: coerceRun(provider.macosHelper.run) } } : {}),
    simulatorFiles: provider.simulatorFiles ?? {
      copyToHost: async (request) =>
        await (await import('./local-simulator-files.ts')).copySimulatorFileToHost(simctl, request),
      openContainer: async (request) =>
        await (await import('./local-simulator-files.ts')).openSimulatorContainer(simctl, request),
      stageFile: async (path, signal) => {
        signal?.throwIfAborted();
        return { path, [Symbol.asyncDispose]: async () => {} };
      },
    },
    simulatorApps: provider.simulatorApps ?? {
      list: async (device, options) =>
        await (
          await import('./local-simulator-apps.ts')
        ).readSimulatorAppMetadata(tools, device, options),
      readInfoPlist: async (request) =>
        await (await import('./local-simulator-apps.ts')).readSimulatorAppInfoPlist(tools, request),
    },
    devicectl: {
      run: provider.devicectl
        ? coerceRun(provider.devicectl.run)
        : async (args, options) => await runCommand('xcrun', ['devicectl', ...args], options),
    },
    plist,
    whichCommand:
      provider.whichCommand ?? (async (cmd) => await whichCmd(cmd, commandHostEnvironment().env)),
  };
}

export function resolveAppleToolProvider(provider?: AppleToolProvider): AppleToolProvider {
  return appleToolProviderScope.resolve(provider);
}

export async function withAppleToolProvider<T>(
  provider: AppleToolProvider | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return await appleToolProviderScope.run(provider, fn);
}

export function hasScopedAppleToolProvider(): boolean {
  return appleToolProviderScope.hasScope();
}

export async function runAppleToolCommand(
  cmd: string,
  args: string[],
  options?: ExecOptions,
): Promise<ExecResult> {
  return await resolveAppleToolProvider().runCommand(cmd, args, options);
}

/** An xcrun argv for a tool other than simctl; a simctl argv is a ScopedSimctlCommand. */
type XcrunToolArgs = readonly ['devicectl' | 'xcdevice' | 'xctrace', ...string[]];

export async function runXcrun(
  args: ScopedSimctlCommand | XcrunToolArgs,
  options?: AppleToolExecOptions,
): Promise<ExecResult> {
  const provider = resolveAppleToolProvider();
  if (args[0] === 'simctl') {
    return await provider.simctl.run(simctlCommandArgs(args), options);
  }
  const [tool, ...toolArgs] = args;
  if (tool === 'devicectl') {
    return await provider.devicectl.run(toolArgs, options);
  }
  return await runAppleToolCommand('xcrun', [...args], options);
}

export async function readApplePlistJson(
  plistPath: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  return (await resolveAppleToolProvider().plist?.readJson(plistPath, signal)) ?? null;
}

// Scoped providers are SDK-supplied callbacks; coerce their results once at
// the boundary (see coerceExecResult) so platform code can trust the types.
function coerceRunCommand(run: AppleToolCommandExecutor): AppleToolCommandExecutor {
  return async (cmd, args, options) => coerceExecResult(await run(cmd, args, options));
}

function coerceRun<Args>(
  run: (args: Args, options?: ExecOptions) => Promise<ExecResult>,
): (args: Args, options?: ExecOptions) => Promise<ExecResult> {
  return async (args, options) => coerceExecResult(await run(args, options));
}

async function readPlistJsonWithCommand(
  runCommand: AppleToolCommandExecutor,
  plistPath: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  try {
    const result = await runCommand('plutil', ['-convert', 'json', '-o', '-', plistPath], {
      allowFailure: true,
      timeoutMs: APPLE_PLIST_TIMEOUT_MS,
      signal,
    });
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return null;
    }
    return JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
