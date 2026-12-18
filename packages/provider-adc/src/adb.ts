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
 * no other signal for it. A device command that itself exits 255 without stderr looks the same.
 */
const STREAM_CLOSED: AndroidAdbFailureClassification = {
  reason: 'connection_dropped',
  hint: 'The shell stream to the leased device closed before the device reported an exit status. The command may have run: check the device state before you repeat a command that changes it.',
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

export type AdcAdbProvider = AndroidAdbProvider & {
  /** Restores the verification value the lease turned off, over the closing tunnel's socket. */
  restoreInstallVerification(socketSpec: string): Promise<void>;
};

export function createAdbProvider(
  serial: string,
  socket: () => string,
  env: NodeJS.ProcessEnv,
): AdcAdbProvider {
  const adb = adbExecutable(env);
  const childEnv = adbEnvironment(env);
  const scope = { host: { env: childEnv, cwd: '.' }, requestEnv: {} };
  function route(args: readonly string[], serverPort?: number, socketSpec?: string) {
    const { target, command } = parseAndroidAdbArgv(args);
    if (target.hostGlobals || target.server.kind !== 'ambient' || serverPort !== undefined)
      throw new AppError('INVALID_ARGS', 'This Android lease owns its ADB server.');
    requireManagedAndroidAdbCommand(command);
    const selected = requireManagedAndroidAdbSerial(target, serial);
    return serializeAndroidAdbInvocation({
      target: { ...selected, hostGlobals: ['-L', socketSpec ?? socket()] },
      command,
    });
  }
  async function run(...[args, options, socketSpec]: [...Parameters<AndroidAdbExecutor>, string?]) {
    const argv = route(args, options?.serverPort, socketSpec);
    const terminal = () =>
      withoutCommandExecutorOverride(() => runCmd(adb, argv, { ...options, env: childEnv }));
    return await withCommandHost(scope, terminal);
  }
  async function shell(...[args, options, socketSpec]: Parameters<typeof run>) {
    try {
      const result = await run(args, options, socketSpec);
      return endedWithoutExitStatus(result) ? { ...result, failure: STREAM_CLOSED } : result;
    } catch (error) {
      if (error instanceof AppError && endedWithoutExitStatus(error.details ?? {}))
        throw attachAdbFailureHint(error, STREAM_CLOSED);
      throw error;
    }
  }
  const settings = async (words: [verb: string, ...value: string[]], socketSpec?: string) =>
    await runAdbShell(
      async (args, options) => await shell(args, options, socketSpec),
      ['settings', words[0], ...VERIFY_ADB_INSTALLS, ...words.slice(1)],
      { timeoutMs: SETTINGS_TIMEOUT_MS },
    );
  // Saved before the write, so the lease restores a write whose outcome it never saw.
  let saved: string | undefined;
  let disabling: Promise<void> | undefined;
  async function disableVerification() {
    const previous = (await settings(['get'])).stdout.trim();
    if (!VERIFICATION_ON.has(previous)) return;
    saved ??= previous;
    await settings(['put', '0']);
  }
  return {
    exec: async (args, options) => {
      const command = parseAndroidAdbArgv(args).command[0] ?? '';
      if (INSTALL_COMMANDS.has(command)) {
        // The first install turns verification off for the whole lease; a failed attempt runs again.
        disabling ??= disableVerification().catch((error: unknown) => {
          disabling = undefined;
          throw error;
        });
        await disabling;
        return await run(args, options);
      }
      if (DEVICE_SHELL_COMMANDS.has(command)) return await shell(args, options);
      return await run(args, options);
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
    async restoreInstallVerification(socketSpec) {
      if (saved === undefined) return;
      const words: [string, ...string[]] = saved === 'null' ? ['delete'] : ['put', saved];
      try {
        await settings(words, socketSpec);
      } catch (error) {
        // Writing the saved value again is idempotent, so one dropped stream gets one more try.
        if (!(error instanceof AppError) || error.details?.adbFailure !== 'connection_dropped')
          throw error;
        await settings(words, socketSpec);
      }
      saved = undefined;
    },
  };
}
