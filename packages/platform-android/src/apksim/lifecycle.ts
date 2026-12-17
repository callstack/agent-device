import { runCmdBackground, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import {
  readCurrentOwnerIdentity,
  signalProcessGroupBestEffort,
} from '@agent-device/host-kit/process';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { registerApksimOwner } from './owner.ts';
import { apksimEnv } from './packages.ts';
import { instanceRoot, controlUnavailable, type Control } from './control.ts';

type Running = {
  packageName: string;
  child: ExecBackgroundResult['child'];
  exited: Promise<void>;
  registration?: ReturnType<typeof registerApksimOwner>;
};

const INT32_LIMIT = 2 ** 31;
const intentExtraValues = new Map<string, (value: string) => boolean>([
  ['--es', () => true],
  ['--ez', (value) => value === 'true' || value === 'false'],
  [
    '--ei',
    (value) =>
      /^-?\d+$/.test(value) && Number(value) >= -INT32_LIMIT && Number(value) < INT32_LIMIT,
  ],
]);

function splitIntentExtras(launchArgs: readonly string[]) {
  const options: string[] = [];
  const extras: string[] = [];
  for (let index = 0; index < launchArgs.length; index += 1) {
    const flag = launchArgs[index]!;
    const accepts = intentExtraValues.get(flag);
    if (!accepts) {
      options.push(flag);
      continue;
    }
    const key = launchArgs[index + 1];
    const value = launchArgs[index + 2];
    if (!key || value === undefined || !accepts(value) || (key + value).includes('\0')) {
      throw new AppError(
        'INVALID_ARGS',
        'apksim intent extras are --es KEY VALUE, --ez KEY true|false and --ei KEY INT32, without null bytes.',
        { flag, index },
      );
    }
    extras.push(flag, key, value);
    index += 2;
  }
  return { options, extras };
}

export function launchOptions(input: OpenApplicationInput) {
  const { activity, launchArgs = [], clearAppState } = input.execution;
  const { options, extras } = splitIntentExtras(launchArgs);
  if (
    input.runtimeLaunchUrl ||
    input.positionals.length > 1 ||
    options.some(
      (arg) =>
        !['--window', '--headless', '--fresh'].includes(arg) && !/^--profile=[a-z-]+$/.test(arg),
    )
  ) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'apksim accepts --window, --headless, --fresh, --profile=NAME and --es, --ez or --ei KEY VALUE launch arguments.',
    );
  }
  return {
    fresh: clearAppState || options.includes('--fresh'),
    args: [
      ...(options.includes('--window') ? ['--window'] : ['--headless']),
      ...(activity ? ['--activity', activity] : []),
      ...options
        .filter((arg) => arg.startsWith('--profile='))
        .flatMap((arg) => ['--profile', arg.slice(10)]),
      ...(extras.length > 0 ? ['--', ...extras] : []),
    ],
  };
}

function systemErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, errno } = error as NodeJS.ErrnoException;
  return typeof errno === 'number' ? code : undefined;
}

function startFailure(error: unknown): AppError {
  if (error instanceof AppError) {
    const errno = systemErrorCode(error.cause);
    return new AppError(error.code, error.message, { cmd: 'android', ...(errno ? { errno } : {}) });
  }
  const errno = systemErrorCode(error);
  return new AppError('COMMAND_FAILED', 'apksim did not start.', {
    cmd: 'android',
    ...(errno ? { errno, hint: startHint(errno) } : {}),
  });
}

function startHint(errno: string): string {
  return errno === 'E2BIG'
    ? 'The launch arguments are too long (E2BIG). Shorten them and retry.'
    : `The daemon host cannot start android (${errno}). Check the Android CLI installation.`;
}

export class ApksimProcesses {
  private readonly running = new Map<string, Running>();

  owns(instance: string, name: string): boolean {
    const run = this.running.get(instance);
    return run?.packageName === name && run.registration?.current() === true;
  }

  async stop(instance: string, target?: string): Promise<void> {
    const run = this.running.get(instance);
    if (!run) return;
    if (target && target !== run.packageName)
      throw new AppError(
        'INVALID_ARGS',
        'The requested package does not own this apksim instance.',
      );
    if (!run.registration?.current()) {
      await this.terminate(run);
      return;
    }
    const quit = new AbortController();
    void run.registration.control('quit', quit.signal).catch(() => undefined);
    const exit = await settleWithin(() => run.exited, 2000);
    quit.abort();
    if (exit.kind === 'settled' || this.running.get(instance) !== run) return;
    await this.terminate(run);
  }

  private async terminate(run: Running) {
    if (run.child.pid) signalProcessGroupBestEffort(run.child.pid, 'SIGKILL');
    if ((await settleWithin(() => run.exited, 2000)).kind === 'deadline') {
      throw new AppError('COMMAND_FAILED', 'apksim did not exit after SIGKILL.');
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.running.keys()].map(async (name) => await this.stop(name)));
  }

  async requireStopped(instance: string, control: Control, signal: AbortSignal): Promise<void> {
    try {
      await control('ping', signal);
    } catch (error) {
      if (controlUnavailable(error)) return;
      throw error;
    }
    throw new AppError('DEVICE_IN_USE', 'Another process owns this apksim instance.', {
      hint: `If the instance is orphaned, run ANDROID_CLI_APKSIM=1 android apksim -- ctl ${instance} quit.`,
    });
  }

  async launch(
    androidCli: string,
    instance: string,
    packageName: string,
    args: string[],
    control: Control,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    let background: ExecBackgroundResult;
    try {
      background = runCmdBackground(
        androidCli,
        ['apksim', '--', 'run', packageName, '--instance', instance, ...args],
        {
          envOverrides: apksimEnv,
          detached: true,
          captureOutput: false,
          allowFailure: true,
        },
      );
    } catch (error) {
      throw startFailure(error);
    }
    const { child, wait } = background;
    const idle = Promise.withResolvers<void>();
    for (const stream of [child.stdout, child.stderr]) {
      let previous = '';
      stream?.on('data', (chunk: Buffer) => {
        const text = previous + chunk.toString();
        if (text.includes('DROIDSIM-RUN idle')) idle.resolve();
        previous = text.slice(-32);
      });
    }
    const exited = wait
      .then(
        ({ exitCode }) =>
          idle.reject(new AppError('COMMAND_FAILED', 'apksim exited during launch.', { exitCode })),
        (error: unknown) => idle.reject(startFailure(error)),
      )
      .then(async () => {
        await run.registration?.release();
        if (this.running.get(instance) === run) this.running.delete(instance);
      });
    const run: Running = { child, packageName, exited };
    this.running.set(instance, run);
    const startup = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    try {
      await awaitWithSignal(idle.promise, startup);
      startup.throwIfAborted();
      if ((await control('ping', startup)).toString().trim() !== 'pong') {
        throw new AppError('COMMAND_FAILED', 'Invalid apksim ping response.');
      }
      if (this.running.get(instance) !== run)
        throw new AppError('COMMAND_FAILED', 'apksim exited before registration.');
      run.registration = registerApksimOwner(instanceRoot(instance), readCurrentOwnerIdentity());
    } catch (error) {
      if (this.running.get(instance) === run) await this.stop(instance);
      signal.throwIfAborted();
      throw error;
    }
  }
}
