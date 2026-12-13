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
import { instanceRoot, type Control } from './control.ts';

type Running = {
  packageName: string;
  control: Control;
  child: ExecBackgroundResult['child'];
  exited: Promise<void>;
  registration?: ReturnType<typeof registerApksimOwner>;
};

export function launchOptions(input: OpenApplicationInput) {
  const { activity, launchArgs = [], clearAppState } = input.execution;
  if (
    input.runtimeLaunchUrl ||
    input.positionals.length > 1 ||
    launchArgs.some(
      (arg) =>
        !['--window', '--headless', '--fresh'].includes(arg) && !/^--profile=[a-z-]+$/.test(arg),
    )
  ) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'apksim accepts --window, --headless, --fresh and --profile=NAME launch arguments.',
    );
  }
  return {
    fresh: clearAppState || launchArgs.includes('--fresh'),
    args: [
      ...(launchArgs.includes('--window') ? ['--window'] : ['--headless']),
      ...(activity ? ['--activity', activity] : []),
      ...launchArgs
        .filter((arg) => arg.startsWith('--profile='))
        .flatMap((arg) => ['--profile', arg.slice(10)]),
    ],
  };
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
    void run.control('quit', quit.signal).catch(() => undefined);
    const exit = await settleWithin(() => run.exited, 2000);
    quit.abort();
    if (exit.kind === 'settled' || this.running.get(instance) !== run) return;
    await this.terminate(run);
  }

  private async terminate(run: Running) {
    if (run.child.pid) signalProcessGroupBestEffort(run.child.pid, 'SIGKILL');
    if ((await settleWithin(() => run.exited, 2000)).kind === 'deadline') {
      throw new AppError('COMMAND_FAILED', 'apksim did not exit after quit.');
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.running.keys()].map(async (name) => await this.stop(name)));
  }

  async requireStopped(instance: string, control: Control, signal: AbortSignal): Promise<void> {
    try {
      await control('ping', signal);
    } catch (error) {
      const cause = error instanceof AppError ? error.cause : undefined;
      if (
        cause instanceof Error &&
        'code' in cause &&
        (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT')
      )
        return;
      throw error;
    }
    throw new AppError('DEVICE_IN_USE', 'Another process owns this apksim instance.', {
      hint: `If the instance is orphaned, run ANDROID_CLI_APKSIM=1 android apksim -- ctl ${instance} quit.`,
    });
  }

  async launch(
    instance: string,
    packageName: string,
    args: string[],
    control: Control,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const { child, wait } = runCmdBackground(
      'android',
      ['apksim', '--', 'run', packageName, '--instance', instance, ...args],
      {
        envOverrides: apksimEnv,
        detached: true,
        captureOutput: false,
        allowFailure: true,
      },
    );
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
        idle.reject,
      )
      .then(async () => {
        if (this.running.get(instance) === run) this.running.delete(instance);
        await run.registration?.release();
      });
    const run: Running = { child, packageName, control, exited };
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
