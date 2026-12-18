import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  runCmd,
  withCommandHost,
  withoutCommandExecutorOverride,
} from '@agent-device/host-kit/command';
import { AppError } from '@agent-device/kernel/errors';
import {
  attachAdbFailureHint,
  parseAndroidAdbArgv,
  requireManagedAndroidAdbCommand,
  requireManagedAndroidAdbSerial,
  runAdbShell,
  serializeAndroidAdbInvocation,
  type AndroidAdbExecutor,
  type AndroidAdbFailureClassification,
  type AndroidAdbProvider,
} from '@agent-device/platform-android/mechanics';

const DEVICE_SHELL_COMMANDS = new Set(['shell', 'exec-out']);
const INSTALL_COMMANDS = new Set(['install', 'install-multiple']);
/** On Google Play images the verifier can hold an adb install behind a Play Protect scan dialog. */
const VERIFY_ADB_INSTALLS = ['global', 'verifier_verify_adb_installs'];
/** `null` is an unset value, which the package manager reads as on. */
const VERIFICATION_ON = new Set(['1', 'null']);
const SETTINGS_TIMEOUT_MS = 10_000;

/**
 * The adb client exits 255 with no stderr when a shell v2 stream closes before the device sends
 * the command's exit status. ADC can close one stream and keep the lease connection, and it sends
 * no other signal for it.
 */
const STREAM_CLOSED: AndroidAdbFailureClassification = {
  reason: 'connection_dropped',
  hint: 'The shell stream to the leased device closed before the device reported an exit status. Retry the command.',
  retriable: true,
};

function endedWithoutExitStatus(result: { exitCode?: unknown; stderr?: unknown }) {
  return result.exitCode === 255 && result.stderr === '';
}

export function adbExecutable(env: NodeJS.ProcessEnv) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  return sdk ? path.join(sdk, 'platform-tools', 'adb') : 'adb';
}

export function adbEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: env.TMPDIR,
    ANDROID_USER_HOME: env.ANDROID_USER_HOME,
    ANDROID_SDK_HOME: env.ANDROID_SDK_HOME,
    ADB_VENDOR_KEYS: env.ADB_VENDOR_KEYS,
    ADB_LOCAL_TRANSPORT_MAX_PORT: '1',
    ADB_MDNS_AUTO_CONNECT: '0',
  };
}

export function createAdbProvider(
  serial: string,
  socket: () => string,
  env: NodeJS.ProcessEnv,
): AndroidAdbProvider {
  const adb = adbExecutable(env);
  const childEnv = adbEnvironment(env);
  const scope = { host: { env: childEnv, cwd: '.' }, requestEnv: {} };
  function route(args: readonly string[], serverPort?: number) {
    const { target, command } = parseAndroidAdbArgv(args);
    if (target.hostGlobals || target.server.kind !== 'ambient' || serverPort !== undefined)
      throw new AppError('INVALID_ARGS', 'This Android lease owns its ADB server.');
    requireManagedAndroidAdbCommand(command);
    const selected = requireManagedAndroidAdbSerial(target, serial);
    const socketSpec = socket();
    return serializeAndroidAdbInvocation({
      target: { ...selected, hostGlobals: ['-L', socketSpec] },
      command,
    });
  }
  const run: AndroidAdbExecutor = async (args, options) => {
    const argv = route(args, options?.serverPort);
    const terminal = () =>
      withoutCommandExecutorOverride(() => runCmd(adb, argv, { ...options, env: childEnv }));
    return await withCommandHost(scope, terminal);
  };
  let installs: Promise<unknown> = Promise.resolve();
  // Concurrent installs share one setting, so they run one at a time.
  function installWithoutVerification(install: () => ReturnType<AndroidAdbExecutor>) {
    const next = installs.then(async () => await withoutInstallVerification(run, install));
    installs = next.catch(() => {});
    return next;
  }
  return {
    exec: async (args, options) => {
      const command = parseAndroidAdbArgv(args).command[0] ?? '';
      if (INSTALL_COMMANDS.has(command))
        return await installWithoutVerification(async () => await run(args, options));
      if (!DEVICE_SHELL_COMMANDS.has(command)) return await run(args, options);
      try {
        const result = await run(args, options);
        return endedWithoutExitStatus(result) ? { ...result, failure: STREAM_CLOSED } : result;
      } catch (error) {
        if (error instanceof AppError && endedWithoutExitStatus(error.details ?? {}))
          throw attachAdbFailureHint(error, STREAM_CLOSED);
        throw error;
      }
    },
    spawn: (args, options) => {
      const argv = route(args, options?.serverPort);
      return spawn(adb, argv, {
        cwd: options?.cwd,
        stdio: options?.stdio,
        detached: options?.detached,
        signal: options?.signal,
        env: childEnv,
      });
    },
  };
}

/** Turns adb install verification off for one install and restores the device's value after it. */
async function withoutInstallVerification(
  adb: AndroidAdbExecutor,
  install: () => ReturnType<AndroidAdbExecutor>,
) {
  const settings = async (words: string[], allowFailure: boolean) =>
    await runAdbShell(adb, ['settings', ...words], {
      allowFailure,
      timeoutMs: SETTINGS_TIMEOUT_MS,
    });
  const read = await settings(['get', ...VERIFY_ADB_INSTALLS], true);
  const previous = read.stdout.trim();
  if (read.exitCode !== 0 || !VERIFICATION_ON.has(previous)) return await install();
  const disabled = await settings(['put', ...VERIFY_ADB_INSTALLS, '0'], true);
  if (disabled.exitCode !== 0) return await install();
  try {
    return await install();
  } finally {
    await settings(
      previous === 'null'
        ? ['delete', ...VERIFY_ADB_INSTALLS]
        : ['put', ...VERIFY_ADB_INSTALLS, previous],
      false,
    );
  }
}
