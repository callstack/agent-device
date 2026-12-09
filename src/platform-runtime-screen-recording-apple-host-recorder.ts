import fs from 'node:fs';
import type { ExecBackgroundResult, ExecResult } from '@agent-device/host-kit/command';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type {
  HostCommandResult,
  ManagedProcessIdentity,
} from '@agent-device/contracts/platform-runtime-host';
import type { ScreenRecordingBackgroundProcess } from '@agent-device/contracts/screen-recording-runtime-host';
import {
  inspectManagedProcess,
  resolveManagedProcessIdentity,
  resolveManagedProcessTree,
  terminateManagedProcessSet,
  type ManagedProcessCommandMatcher,
} from './platform-runtime-screen-recording-process-host.ts';

const READY_POLL_MS = 250;
const LIVENESS_GRACE_MS = 50;
const IDENTITY_POLL_MS = 25;
const IDENTITY_TIMEOUT_MS = 2_000;
const UNPUBLISHED_STOP_GRACE_MS = 5_000;

// A host recorder keeps the command it was started with, except that `xcrun simctl` execs `simctl`.
// Some Xcode installs provide simctl as a bash launcher that execs the same binary, so the persisted
// command may carry the launcher's absolute path instead of the `xcrun simctl` prefix.
const appleHostRecorderCommandMatches: ManagedProcessCommandMatcher = (persisted, observed) => {
  if (persisted === observed) return true;
  const launcherArgs = /^(?:(?:\S*\/)?xcrun simctl|\/bin\/bash \/.+?\/simctl) (.+)$/.exec(
    persisted,
  )?.[1];
  const simctlArgs = /^(?:\S*\/)?simctl (.+)$/.exec(observed)?.[1];
  return (
    launcherArgs !== undefined &&
    launcherArgs === simctlArgs &&
    /^(?:--set .+ )?io \S+ recordVideo .+$/.test(launcherArgs)
  );
};

type AppleHostRecorderProcess = Readonly<{
  child: Pick<ExecBackgroundResult['child'], 'kill' | 'pid'>;
  wait: Promise<ExecResult>;
}>;

export type AppleHostRecorderExit =
  | Readonly<{ kind: 'exited'; result: HostCommandResult }>
  | Readonly<{ kind: 'failed'; error: unknown }>;

/**
 * A host process that records one Apple device into `outputPath` and stops on SIGINT. The file it
 * creates is its readiness signal, and `startError` names why it exited before that file appeared.
 */
export type AppleHostRecorder = Readonly<{
  label: string;
  readyTimeoutMs: number;
  start(): AppleHostRecorderProcess | Promise<AppleHostRecorderProcess>;
  startError(outcome: AppleHostRecorderExit): Error;
}>;

export async function startAppleHostRecorder(
  recorder: AppleHostRecorder,
  outputPath: string,
  signal?: AbortSignal,
): Promise<ScreenRecordingBackgroundProcess> {
  signal?.throwIfAborted();
  let background: AppleHostRecorderProcess | undefined;
  try {
    background = await acquireHostRecorderProcess(recorder.start(), signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (background) await rollbackAcquiredHostRecorderProcess(background);
    fs.rmSync(outputPath, { force: true });
    signal?.throwIfAborted();
    throw error;
  }
  if (!background) throw new Error(`${recorder.label} acquisition did not return a process`);
  let rootMarker: ManagedProcessIdentity | undefined;
  try {
    rootMarker = await waitForManagedProcessIdentity(
      recorder,
      background.child.pid,
      background.wait,
      signal,
    );
    if (!rootMarker) {
      throw new Error(`${recorder.label} did not expose a complete process identity`);
    }
  } catch (error) {
    await rollbackAcquiredHostRecorderProcess(background);
    signal?.throwIfAborted();
    throw error;
  }
  try {
    await waitForReadiness(recorder, outputPath, background.wait, signal);
    // `runCmdBackground('xcrun', ...)` may briefly expose its shell wrapper before that
    // process execs CoreSimulator's `simctl`. Read the root identity again after the output
    // proves the recorder is ready so the durable descriptor and generic startup reaper share
    // the stable post-exec identity already used by the live Apple matcher.
    const postExecRootMarker = (await resolveManagedProcessIdentity(rootMarker.pid)) ?? rootMarker;
    const markers = await resolveManagedProcessTree(postExecRootMarker);
    return createAppleHostRecorderProcess(recorder.label, background, markers);
  } catch (error) {
    await terminateManagedProcessSet(
      [rootMarker],
      background,
      appleHostRecorderCommandMatches,
    ).catch(() => {});
    await background.wait.catch(() => undefined);
    fs.rmSync(outputPath, { force: true });
    signal?.throwIfAborted();
    throw error;
  }
}

async function waitForManagedProcessIdentity(
  recorder: AppleHostRecorder,
  pid: number | undefined,
  wait: Promise<HostCommandResult>,
  signal?: AbortSignal,
): Promise<ManagedProcessIdentity | undefined> {
  const processExit = observeHostRecorderExit(wait);
  const attempts = pid === undefined ? 0 : Math.ceil(IDENTITY_TIMEOUT_MS / IDENTITY_POLL_MS);
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    signal?.throwIfAborted();
    const marker = await resolveManagedProcessIdentity(pid);
    if (marker) return marker;
    const exit = await Promise.race([
      processExit,
      attempt < attempts
        ? delay(IDENTITY_POLL_MS, signal).then(() => undefined)
        : Promise.resolve(undefined),
    ]);
    if (exit) throw recorder.startError(exit);
  }
  return undefined;
}

async function acquireHostRecorderProcess(
  acquisition: AppleHostRecorderProcess | Promise<AppleHostRecorderProcess>,
  signal?: AbortSignal,
): Promise<AppleHostRecorderProcess> {
  const started = Promise.resolve(acquisition);
  if (!signal) return await started;
  if (signal.aborted) {
    if ('child' in acquisition) {
      await rollbackAcquiredHostRecorderProcess(acquisition);
    } else {
      void started.then(rollbackAcquiredHostRecorderProcess).catch(() => undefined);
    }
    throw signal.reason;
  }
  let removeAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbort = () => signal.removeEventListener('abort', onAbort);
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([started, aborted]);
  } catch (error) {
    if (!signal.aborted) throw error;
    void started.then(rollbackAcquiredHostRecorderProcess).catch(() => undefined);
    throw signal.reason;
  } finally {
    removeAbort();
  }
}

async function rollbackAcquiredHostRecorderProcess(
  process: AppleHostRecorderProcess,
): Promise<void> {
  // CONSERVATIVE: Give the recorder time to exit on its own, and simctl time to detach from
  // CoreSimulator, before forcing exit; revisit only when a recorder can acknowledge detachment.
  process.child.kill('SIGINT');
  const outcome = await settleWithin(
    () => process.wait.catch(() => undefined),
    UNPUBLISHED_STOP_GRACE_MS,
  );
  if (outcome.kind === 'deadline') {
    process.child.kill('SIGKILL');
    await process.wait.catch(() => undefined);
  }
}

function createAppleHostRecorderProcess(
  label: string,
  background: AppleHostRecorderProcess,
  markers: readonly ManagedProcessIdentity[],
): ScreenRecordingBackgroundProcess {
  let termination: Promise<void> | undefined;
  let terminatedByOwner = false;
  const runTermination = () =>
    terminateManagedProcessSet(markers, background, appleHostRecorderCommandMatches).then(
      (outcome) => {
        if (outcome === 'ownership-lost') {
          throw new Error(`${label} process ownership changed before cleanup`);
        }
        terminatedByOwner = outcome === 'terminated';
      },
    );
  // Only a confirmed termination stays memoized: `record stop` is the one seam its owner gets
  // to re-drive a termination the host refused.
  const terminate = () => {
    termination ??= runTermination().catch((error: unknown) => {
      termination = undefined;
      throw error;
    });
    return termination;
  };
  const wait = background.wait.then(async (result) => {
    const ownerTermination = termination;
    if (ownerTermination) await ownerTermination.catch(() => undefined);
    return terminatedByOwner && result.exitCode !== 0 ? { ...result, exitCode: 0 } : result;
  });
  return Object.freeze({
    markers: Object.freeze([...markers]),
    wait,
    terminate,
  });
}

export function inspectAppleHostRecorderProcess(marker: ManagedProcessIdentity) {
  return inspectManagedProcess(marker, appleHostRecorderCommandMatches);
}

export async function terminateAppleHostRecorderProcess(marker: ManagedProcessIdentity) {
  return await terminateManagedProcessSet([marker], undefined, appleHostRecorderCommandMatches);
}

async function waitForReadiness(
  recorder: AppleHostRecorder,
  outputPath: string,
  wait: Promise<HostCommandResult>,
  signal?: AbortSignal,
): Promise<void> {
  const processExit = observeHostRecorderExit(wait);
  let settled: AppleHostRecorderExit | undefined;
  void processExit.then((outcome) => {
    settled = outcome;
  });
  await Promise.resolve();
  const attempts = Math.ceil(recorder.readyTimeoutMs / READY_POLL_MS);
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    signal?.throwIfAborted();
    if (settled) throw recorder.startError(settled);
    if (fs.existsSync(outputPath)) {
      const exit = await Promise.race([
        processExit,
        delay(LIVENESS_GRACE_MS, signal).then(() => undefined),
      ]);
      if (exit) throw recorder.startError(exit);
      return;
    }
    if (attempt === attempts) {
      throw new Error(
        `${recorder.label} did not create its output within ${recorder.readyTimeoutMs}ms`,
      );
    }
    const exit = await Promise.race([
      processExit,
      delay(READY_POLL_MS, signal).then(() => undefined),
    ]);
    if (exit) throw recorder.startError(exit);
  }
}

function observeHostRecorderExit(wait: Promise<HostCommandResult>): Promise<AppleHostRecorderExit> {
  return wait.then(
    (result) => ({ kind: 'exited' as const, result }),
    (error: unknown) => ({ kind: 'failed' as const, error }),
  );
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => finish(), milliseconds);
    if (!signal) return;
    const onAbort = () => finish(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
