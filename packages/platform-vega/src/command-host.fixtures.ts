import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from './__tests__/tmp-dir.ts';
import type { PlatformHost } from 'agent-device/plugins';
import type { VegaCommandOptions, VegaCommandResult, VegaCommandRunner } from './command-host.ts';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import type { VegaDeviceCommandOptions } from './device-shell.ts';
import { createVegaToolProvider } from './tool-provider.ts';
import { createVegaToolbox, type VegaToolbox } from './toolbox.ts';

/** One command the plugin asked its host to run, plus what the host was told about it. */
export type VegaHostStubCommand = Readonly<{
  executable: string;
  args: readonly string[];
  timeoutMs: number | undefined;
  allowFailure: boolean | undefined;
  signal: AbortSignal | undefined;
  /** The command written to an open device shell; absent for a plain run. */
  command?: string;
}>;

export type VegaHostStub = Readonly<{
  toolbox: VegaToolbox;
  host: PlatformHost;
  /** Every command the plugin asked the host to run, in order. */
  commands: VegaHostStubCommand[];
  /** How many times the plugin asked the host to resolve an executable on its PATH. */
  pathProbes(): number;
  /** How many interactive shells the plugin opened. */
  shellOpens(): number;
  /** Queues one answer for the next command; exit code 0 is the common case. */
  answer(answer?: Partial<VegaCommandResult> & Readonly<{ stdout?: string }>): void;
}>;

const NO_ANSWER: VegaCommandResult = Object.freeze({
  stdout: '',
  stderr: 'vega-host-stub: no answer queued',
  exitCode: 1,
});

/**
 * Binds the plugin's toolbox to an in-memory host for colocated unit tests: nothing spawns, and
 * every command the plugin asks for is recorded with the executable and argv the plugin built. Tests
 * assert on those, which is what this family's CLI contract is.
 */
export function createVegaHostStub(
  input: Readonly<{
    env?: Readonly<Record<string, string | undefined>>;
    /** The executables the host's `PATH` resolves; `['vega']` is the common case. */
    onPath?: readonly string[];
    /** Absolute paths the host finds executable, for the home's default-install probe. */
    executableFiles?: readonly string[];
    /** The stdout every command answers with, for a test about an answer rather than about argv. */
    stdout?: string;
    /** Answers one command. Takes precedence over `stdout` and the queued answers. */
    respond?: (
      executable: string,
      args: readonly string[],
      command: string | undefined,
    ) => Partial<VegaCommandResult> & Readonly<{ stdout?: string; closesShell?: boolean }>;
    /** Rejected one command, the way the host rejects a spawn it cannot start. */
    reject?: (executable: string, args: readonly string[]) => Error;
    /** Answers a loopback HTTP request, for a test about the Automation Toolkit route. */
    requestLoopbackHttp?: PlatformHost['requestLoopbackHttp'];
  }> = {},
): VegaHostStub {
  const onPath = new Set(input.onPath ?? ['vega']);
  const executableFiles = new Set(input.executableFiles ?? []);
  const commands: VegaHostStubCommand[] = [];
  let shellOpens = 0;
  const answers: VegaCommandResult[] = [];
  let pathProbes = 0;
  const host = Object.freeze({
    env: input.env ?? { PATH: '/usr/bin', HOME: '/host-home' },
    cwd: '/host-cwd',
    stateDir: '/host-state',
    // What the host says about the machine its commands run on. This family never reads these: its
    // devices are reached through the Vega CLI, and no install layout or launch argv is derived.
    hostOs: 'linux',
    nodeExecutablePath: '/usr/bin/node',
    nodeVersion: 'v24.0.0',
    temporaryDirectory: '/tmp',
    processId: 4242,
    emitDiagnostic: () => {},
    withDiagnosticTimer: async (_phase: string, operation: () => Promise<unknown>) =>
      await operation(),
    isFileExecutable: async (candidate: string) => executableFiles.has(candidate),
    isExecutableOnPath: async (executable: string) => {
      pathProbes += 1;
      return onPath.has(executable);
    },
    // Neither this family nor its devices are host processes: everything goes through the Vega CLI.
    processes: {
      list: async () => [],
      readIdentities: async () => new Map(),
      expandTree: (rootPids, processes) =>
        [...processes].filter((processInfo) => [...rootPids].includes(processInfo.pid)),
      judgeRecordedLiveness: async (records) => [...records].map(() => 'unobserved' as const),
      readExecutablePaths: async () => new Map(),
      reapOwnedRecords: async () => {
        throw new Error('the Vega family never reaps host processes');
      },
      withLock: async () => {
        throw new Error('the Vega family takes no host lock');
      },
    } satisfies PlatformHost['processes'],
    runCommand: async (
      executable: string,
      args: string[],
      options: {
        timeoutMs?: number;
        allowFailure?: boolean;
        signal?: AbortSignal;
      },
    ): Promise<VegaCommandResult> => {
      commands.push({
        executable,
        args,
        timeoutMs: options.timeoutMs,
        allowFailure: options.allowFailure,
        signal: options.signal,
      });
      if (input.reject) throw input.reject(executable, args);
      if (input.respond) return toResult(input.respond(executable, args, undefined));
      if (input.stdout !== undefined) return toResult({ stdout: input.stdout });
      return answers.shift() ?? NO_ANSWER;
    },
    requestLoopbackHttp:
      input.requestLoopbackHttp ??
      (async () => {
        throw new Error('vega-host-stub: no loopback request expected');
      }),
    // An open `vda shell`: each command written to it is recorded like a run, with that command,
    // and answered by `respond` followed by the end marker the session waits for. `reject` and queued
    // `answer()`s apply to plain runs only.
    openInteractiveCommand: async (executable: string, args: readonly string[]) => {
      shellOpens += 1;
      const listeners: ((chunk: string) => void)[] = [];
      let ended!: () => void;
      const exited = new Promise<void>((resolve) => (ended = resolve));
      const emit = (chunk: string) => queueMicrotask(() => listeners.forEach((l) => l(chunk)));
      emit('Welcome to Vega OS\n');
      return {
        write: (line: string) => {
          const match =
            /^(.*) 2>\/dev\/null; status=\$\?; echo; echo (__AGENT_DEVICE_VEGA_END_\d+__) \$status\n$/s.exec(
              line,
            );
          if (!match) return;
          const [, command, marker] = match;
          if (command === 'true') {
            emit(`\n${marker} 0\n`);
            return;
          }
          commands.push({
            executable,
            args,
            timeoutMs: undefined,
            allowFailure: undefined,
            signal: undefined,
            command: command!,
          });
          const answer = input.respond?.(executable, args, command) ?? {
            stdout: input.stdout ?? '',
          };
          if (answer.closesShell) {
            ended();
            return;
          }
          const result = toResult(answer);
          emit(`${result.stdout}\n${marker} ${result.exitCode}\n`);
        },
        onStdout: (listener: (chunk: string) => void) => {
          listeners.push(listener);
        },
        exited,
        terminate: () => ended(),
      };
    },
  }) as unknown as PlatformHost;
  return Object.freeze({
    toolbox: createVegaToolbox(host),
    host,
    commands,
    pathProbes: () => pathProbes,
    shellOpens: () => shellOpens,
    answer: (answer) => {
      answers.push(toResult(answer));
    },
  });
}

/** One CLI call a module made through the family's command route. */
export type VegaCommandRunnerStubCall = Readonly<{
  args: readonly string[];
  timeoutMs: number | undefined;
  allowFailure: boolean | undefined;
}>;

export type VegaCommandRunnerStub = VegaCommandRunner &
  Readonly<{ calls: VegaCommandRunnerStubCall[] }>;

/**
 * The plugin's command route with recorded argv, for a test about one module's CLI calls rather than
 * about the host seam. It answers queued results and nothing spawns.
 */
export function createVegaCommandRunnerStub(
  answers: readonly (Partial<VegaCommandResult> & Readonly<{ stdout?: string }>)[] = [],
): VegaCommandRunnerStub {
  const queued = answers.map(toResult);
  const calls: VegaCommandRunnerStubCall[] = [];
  return {
    calls,
    resolveExecutable: async () => 'vega',
    run: async (args: readonly string[], options?: VegaCommandOptions) => {
      calls.push({ args, timeoutMs: options?.timeoutMs, allowFailure: options?.allowFailure });
      return queued.shift() ?? { stdout: '', stderr: '', exitCode: 0 };
    },
  };
}

/** The two routes a Vega tool provider runs on, answered by a test: the Vega CLI and the device shell. */
export type VegaAdapterStub = Readonly<{
  isAvailable?: () => Promise<boolean>;
  run: (args: readonly string[], options?: VegaCommandOptions) => Promise<VegaCommandResult>;
  runOnDevice: (
    deviceId: string,
    command: string,
    options?: VegaDeviceCommandOptions,
  ) => Promise<VegaCommandResult>;
}>;

/** The family's real tool provider over test-answered routes, for a test about the commands one module builds. */
export function createVegaToolProviderStub(adapter: VegaAdapterStub): VegaToolProvider {
  return createVegaToolProvider({
    commands: {
      resolveExecutable: async () =>
        (await (adapter.isAvailable?.() ?? true)) ? 'vega' : undefined,
      run: adapter.run,
    },
    deviceShell: {
      run: adapter.runOnDevice,
      toolkitPort: async () => {
        throw new Error(
          'the stub answers toolkit requests through runOnDevice, not a forwarded port',
        );
      },
      forgetToolkitPort: () => undefined,
      surfacesWithoutKeyboardDialog: new Set<string>(),
    },
    // A toolkit request reaches the stub's device route as its JSON-RPC body; its stdout is the reply.
    toolkit: {
      call: async (deviceId, request, options) => {
        const result = await adapter.runOnDevice(deviceId, request, options);
        if (result.exitCode !== 0) throw new Error(result.stderr || 'the toolkit stub failed');
        return result.stdout;
      },
    },
  });
}

/** The fields an agent-device error carries, as a test asserts on them. */
export type AgentDeviceErrorFacts = Error &
  Readonly<{ code: string; details?: Readonly<Record<string, unknown>> }>;

/**
 * Whether `error` is an agent-device error, read from its shape. Plugin tests assert on what an error
 * reports, so they read it here rather than each importing the kernel's error module.
 */
export function isAgentDeviceError(error: unknown): error is AgentDeviceErrorFacts {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string';
}

/** Whether `error` is the kernel's request-canceled error. */
export function isCanceledRequest(error: unknown): boolean {
  return (
    isAgentDeviceError(error) &&
    error.code === 'COMMAND_FAILED' &&
    error.details?.reason === 'request_canceled'
  );
}

/**
 * A Vega CLI the plugin can find: a scratch directory holding an executable `vega`, so a test that
 * names a home proves the resolver answers from a file on disk rather than from a stubbed verdict.
 */
export function createVegaDefaultInstall(homeDirectory: string): string {
  const install = path.join(homeDirectory, 'vega', 'bin', 'vega');
  fs.mkdirSync(path.dirname(install), { recursive: true });
  fs.writeFileSync(install, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return install;
}

/** A scratch host home, for a resolver test that must not read the process home. */
export function createVegaHostHome(): string {
  return mkdtempForTestSync('vega-host-home-');
}

function toResult(
  answer?: Partial<VegaCommandResult> & Readonly<{ stdout?: string }>,
): VegaCommandResult {
  return {
    stdout: answer?.stdout ?? '',
    stderr: answer?.stderr ?? '',
    exitCode: answer?.exitCode ?? 0,
  };
}
