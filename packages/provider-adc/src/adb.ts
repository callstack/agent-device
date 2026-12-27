import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  isCommandTimeoutError,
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
  serializeAndroidAdbInvocation,
  type AndroidAdbFailureClassification,
  type AndroidAdbProvider,
  type AndroidAdbRoute,
} from '@agent-device/platform-android/mechanics';

const DEVICE_SHELL_COMMANDS = new Set(['shell', 'exec-out']);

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

/**
 * The lease's adb provider. `socket` names the lease's own adb server for each call, so the provider
 * reaches only that lease. Without `helperRoute` the provider is a private transport, such as the one
 * a route's teardown uses.
 */
export function createAdbProvider(
  serial: string,
  socket: () => string,
  env: NodeJS.ProcessEnv,
  helperRoute?: AndroidAdbRoute,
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
    const argv = serializeAndroidAdbInvocation({
      target: { ...selected, hostGlobals: ['-L', socketSpec] },
      command,
    });
    return { argv, command };
  }
  return {
    exec: async (args, options) => {
      const { argv, command } = route(args, options?.serverPort);
      const run = () => runCmd(adb, argv, { ...options, env: childEnv });
      const terminal = () => withoutCommandExecutorOverride(run);
      const shell = DEVICE_SHELL_COMMANDS.has(command[0] ?? '');
      try {
        const result = await withCommandHost(scope, terminal);
        return shell && endedWithoutExitStatus(result)
          ? { ...result, failure: STREAM_CLOSED }
          : result;
      } catch (error) {
        if (shell && error instanceof AppError && endedWithoutExitStatus(error.details ?? {}))
          throw attachAdbFailureHint(error, STREAM_CLOSED);
        if (isCommandTimeoutError(error) && command[0] === 'install') {
          error.details = {
            ...error.details,
            hint: 'ADC uses a private ADB server. Check the lease connection and the device screen for an install confirmation prompt, then retry. The timeout includes upload time. For a large app, try a smaller APK.',
          };
        }
        throw error;
      }
    },
    ...(helperRoute ? { route: helperRoute } : {}),
    spawn: (args, options) => {
      const { argv } = route(args, options?.serverPort);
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
