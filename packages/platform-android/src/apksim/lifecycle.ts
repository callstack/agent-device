import path from 'node:path';
import { withProcessLock } from '@agent-device/host-kit/file';
import { runCmdBackground, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import {
  readCurrentOwnerIdentity,
  signalProcessGroupBestEffort,
} from '@agent-device/host-kit/process';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  pinForeignApksim,
  registerApksimOwner,
  reserveApksim,
  type ApksimRegistration,
} from './owner.ts';
import { apksimEnv } from './packages.ts';
import {
  attachedAppStopped,
  commandRejected,
  instanceRoot,
  controlUnavailable,
  isPongReply,
  socketListens,
  type Control,
} from './control.ts';
import { appCrashed, readCrashReport, type CrashReport } from './crash.ts';
import { startLink } from './links.ts';

// A Java crash kept the process for 1.9 s while APKSim wrote the report of every thread.
const CRASH_EXIT_MS = 5000;

type Launched = {
  kind: 'launched';
  packageName: string;
  child: ExecBackgroundResult['child'];
  exited: Promise<void>;
  registration?: ApksimRegistration;
  stopping?: true;
  /** The report that this run wrote when it crashed. */
  crash?: CrashReport;
};

/** An app that another process launched. This daemon never ends it. */
type Attached = { kind: 'attached'; packageName: string; registration: ApksimRegistration };

/** What a session close leaves behind, so that a retry can finish while the app runs. */
type Detached = { kind: 'detached'; packageName: string };

type Running = Launched | Attached | Detached;

export type AppCrash = { path: string; packageName: string };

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

export function launchOptions(input: OpenApplicationInput, link?: string) {
  const { activity, launchArgs = [], clearAppState } = input.execution;
  const { options, extras } = splitIntentExtras(launchArgs);
  // A link launch starts no activity of its own, so it would drop the extras.
  if (link !== undefined && extras.length > 0)
    throw new AppError('INVALID_ARGS', 'apksim intent extras cannot be combined with a link.', {
      dispatched: 'no',
    });
  if (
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
  private pins = 0;
  /** The latest run that opened on each instance. It stays after the exit, to name its crash. */
  private readonly opened = new Map<string, Launched>();

  owns(instance: string, name: string): boolean {
    const app = this.running.get(instance);
    if (app?.packageName !== name || app.kind === 'detached') return false;
    return app.registration?.current() === true;
  }

  attachment(instance: string): ApksimRegistration | undefined {
    const app = this.running.get(instance);
    return app?.kind === 'attached' ? app.registration : undefined;
  }

  /** Whether the record names an app that another process launched. */
  isForeign(instance: string): boolean {
    const kind = this.running.get(instance)?.kind;
    return kind === 'attached' || kind === 'detached';
  }

  /** Pins a foreign app. No command reaches it, and the earlier record stays, until the commit. */
  async attach(instance: string, packageName: string, signal: AbortSignal) {
    if (this.running.get(instance)?.kind === 'launched') return undefined;
    const root = instanceRoot(instance);
    const registration = await pinForeignApksim(root, this.pins++, packageName, signal);
    if (!registration) return undefined;
    const commit = () => {
      const earlier = this.attachment(instance);
      this.running.set(instance, { kind: 'attached', packageName, registration });
      this.opened.delete(instance);
      void earlier?.release();
    };
    return { commit, discard: registration.release };
  }

  async stop(instance: string, target?: string): Promise<void> {
    // A close ends the crash it would report, also when the crashed run has already exited.
    if (!target || this.opened.get(instance)?.packageName === target) this.opened.delete(instance);
    const run = this.running.get(instance);
    if (!run) return;
    if (target && target !== run.packageName)
      throw new AppError(
        'INVALID_ARGS',
        'The requested package does not own this apksim instance.',
      );
    if (run.kind !== 'launched') {
      this.running.set(instance, { kind: 'detached', packageName: run.packageName });
      if (run.kind === 'attached') await run.registration.release();
      return;
    }
    run.stopping = true;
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

  private async terminate(run: Launched) {
    if (run.child.pid) signalProcessGroupBestEffort(run.child.pid, 'SIGKILL');
    if ((await settleWithin(() => run.exited, 2000)).kind === 'deadline') {
      throw new AppError('COMMAND_FAILED', 'apksim did not exit after SIGKILL.');
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.running.keys()].map(async (name) => await this.stop(name)));
  }

  /** The crash that ended the latest app that opened, optionally only for one package. */
  async crashReport(
    instance: string,
    packageName: string | undefined,
    signal?: AbortSignal,
  ): Promise<AppCrash | undefined> {
    const run = this.opened.get(instance);
    if (packageName !== undefined && run?.packageName !== packageName) return undefined;
    return await this.crashOf(instance, run, signal);
  }

  /** Names the crash when a command gets no answer because the app crashed. */
  reportCrashes(instance: string, control: Control): Control {
    return watchCrash(
      control,
      async (signal) => await this.crashReport(instance, undefined, signal),
    );
  }

  /** An app that is going down but still running gets time to exit and write its report. */
  private async crashOf(
    instance: string,
    run: Launched | undefined,
    signal?: AbortSignal,
  ): Promise<AppCrash | undefined> {
    if (!run) return undefined;
    if (this.running.get(instance) === run && !(await instanceListens(instance, signal)))
      await awaitWithSignal(
        settleWithin(() => run.exited, CRASH_EXIT_MS),
        signal,
      );
    // Another run can replace or remove the report after this run wrote it.
    if (!run.crash || readCrashReport(instance)?.identity !== run.crash.identity) return undefined;
    return { path: run.crash.path, packageName: run.packageName };
  }

  /** A killed app leaves its socket file, so the attachment alone does not prove that it runs. */
  async requireAttachedAppRuns(instance: string, signal: AbortSignal): Promise<void> {
    if (this.attachment(instance) && !(await instanceListens(instance, signal)))
      throw attachedAppStopped();
  }

  /**
   * Changes the instance while no other daemon launches, installs or attaches. A run that `work`
   * started ends when the reservation cannot be given back, because the open then fails.
   */
  async reserved(instance: string, work: () => Promise<void>): Promise<void> {
    let run = undefined as Running | undefined;
    try {
      await withProcessLock({
        acquire: async () => reserveApksim(instanceRoot(instance)),
        task: async () => {
          await work();
          run = this.running.get(instance);
        },
      });
    } catch (error) {
      if (run && this.running.get(instance) === run) await this.stop(instance);
      throw error;
    }
  }

  /** Makes room for a launch or an install. It never ends or replaces an attached app. */
  async vacate(instance: string, control: Control, signal: AbortSignal): Promise<void> {
    if (
      this.running.get(instance)?.kind !== 'launched' &&
      (await instanceListens(instance, signal))
    )
      throw instanceInUse(instance, { dispatched: 'no' });
    if (this.attachment(instance)) throw attachedAppStopped();
    await this.stop(instance);
    await this.requireStopped(instance, control, signal);
  }

  async requireStopped(instance: string, control: Control, signal: AbortSignal): Promise<void> {
    try {
      await control('ping', signal);
    } catch (error) {
      if (controlUnavailable(error)) return;
      throw error;
    }
    throw instanceInUse(instance);
  }

  async launch(
    androidCli: string,
    instance: string,
    packageName: string,
    args: string[],
    control: Control,
    signal: AbortSignal,
    link?: string,
  ): Promise<void> {
    if (await instanceListens(instance, signal)) throw instanceInUse(instance);
    signal.throwIfAborted();
    this.opened.delete(instance);
    const earlierReport = readCrashReport(instance)?.identity;
    let background: ExecBackgroundResult;
    try {
      background = runCmdBackground(
        androidCli,
        [
          'apksim',
          '--',
          'run',
          packageName,
          '--instance',
          instance,
          // The link starts the first activity, so the app launches once.
          ...(link === undefined ? [] : ['--no-activity']),
          ...args,
        ],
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
    const bound = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    // An exit rejects both markers, and a launch awaits only the ones it needs.
    for (const marker of [bound, idle]) marker.promise.catch(() => undefined);
    for (const stream of [child.stdout, child.stderr]) {
      let previous = '';
      stream?.on('data', (chunk: Buffer) => {
        const text = previous + chunk.toString();
        if (text.includes('DROIDSIM-RUN bound')) bound.resolve();
        if (text.includes('DROIDSIM-RUN idle')) idle.resolve();
        previous = text.slice(-32);
      });
    }
    const fail = (error: unknown) => {
      bound.reject(error);
      idle.reject(error);
    };
    const exited = wait
      .then(
        ({ exitCode }) => {
          const report = run.stopping ? undefined : readCrashReport(instance);
          if (report === undefined || report.identity === earlierReport)
            throw new AppError('COMMAND_FAILED', 'apksim exited during launch.', { exitCode });
          run.crash = report;
          throw appCrashed(report.path, packageName);
        },
        (error: unknown) => {
          throw startFailure(error);
        },
      )
      // A launch waits on its markers, so every failure, a report read error too, must reach them.
      .catch(fail)
      .then(async () => {
        await run.registration?.release();
        if (this.running.get(instance) === run) this.running.delete(instance);
      });
    const run: Launched = { kind: 'launched', child, packageName, exited };
    this.running.set(instance, run);
    const startup = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    const watched = (target: Control) =>
      watchCrash(target, async (watchSignal) => await this.crashOf(instance, run, watchSignal));
    try {
      await awaitWithSignal(link === undefined ? idle.promise : bound.promise, startup);
      startup.throwIfAborted();
      if (!isPongReply(await watched(control)('ping', startup))) {
        throw new AppError('COMMAND_FAILED', 'Invalid apksim ping response.');
      }
      if (this.running.get(instance) !== run)
        throw new AppError('COMMAND_FAILED', 'apksim exited before registration.');
      run.registration = registerApksimOwner(instanceRoot(instance), readCurrentOwnerIdentity());
      if (link !== undefined) {
        await startLink(watched(run.registration.control), packageName, link, startup);
        await awaitWithSignal(idle.promise, startup);
      }
      this.opened.set(instance, run);
    } catch (error) {
      if (this.running.get(instance) === run) await this.stop(instance);
      signal.throwIfAborted();
      // The spawn is a completed launch step, so a later failure may follow a changed device.
      throw discloseDispatchAfterSteps(error, 1);
    }
  }
}

const processesSlot = Symbol('apksim-processes');

/** The apps of this daemon runtime. Observation reads them outside the runtime that opens them. */
export function apksimProcesses(): ApksimProcesses {
  return runtimeSlot(processesSlot, () => new ApksimProcesses());
}

async function instanceListens(instance: string, signal?: AbortSignal): Promise<boolean> {
  return await socketListens(path.join(instanceRoot(instance), 'control.sock'), signal);
}

function instanceInUse(instance: string, details?: { dispatched: 'no' }): AppError {
  return new AppError('DEVICE_IN_USE', 'Another process owns this apksim instance.', {
    ...details,
    hint: `To attach to an app that Agent Device did not launch, run a plain open with the package it runs, without a link, a relaunch or launch options. If the instance is orphaned, run ANDROID_CLI_APKSIM=1 android apksim -- ctl ${instance} quit.`,
  });
}

function watchCrash(
  control: Control,
  crash: (signal?: AbortSignal) => Promise<AppCrash | undefined>,
): Control {
  return async (command, signal) => {
    try {
      return await control(command, signal);
    } catch (error) {
      signal?.throwIfAborted();
      const unanswered =
        error instanceof AppError && error.code === 'COMMAND_FAILED' && !commandRejected(error);
      const report = unanswered ? await crash(signal) : undefined;
      throw report === undefined ? error : appCrashed(report.path, report.packageName, error);
    }
  };
}
