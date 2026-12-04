import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  ensureAndroidBlockingSystemDialogReady,
  readAndroidAfterActionDialog,
  type AndroidBlockingDialogReadinessResult,
} from '../../android-system-dialog.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { readRefMutationFrame } from '../../../core/ref-frame.ts';
import { refMutationAdmissionResponse } from './interaction-ref-policy.ts';
import type {
  AndroidBlockingDialogObservation,
  AndroidObservationAdapter,
} from '@agent-device/contracts/android-observation';

/**
 * How Android blocking-dialog readiness composes with `@ref` admission around a
 * touch dispatch: recovery is device-mutating, so it must not silently retarget
 * an admitted ref.
 */

export type RefAdmissionContext = {
  ref: string;
  mintedGeneration: number | undefined;
  staleRefsWarning: string | undefined;
};

/**
 * The after-command read, offered to a post-dispatch guard that needs the same focus facts.
 * `read` takes the read once. When that read names the focused package, the guard reads at most
 * the foreground, and the after-command check acts on the shared read. Otherwise the guard runs
 * its own reads, and the after-command check reads again so that it is not older than them.
 * Undefined means the session takes no such read.
 */
export type AndroidAfterActionRead = {
  read(): Promise<AndroidBlockingDialogObservation | undefined>;
};

export type ReadinessOutcome<TResult> =
  | { aborted: true; response: DaemonResponse }
  | {
      aborted: false;
      readiness: AndroidBlockingDialogReadinessResult;
      runtimeResult: TResult;
    };

export async function runWithAndroidDialogReadinessCheck<TResult>(
  session: SessionState,
  command: string,
  options: { refContext: RefAdmissionContext | undefined },
  run: (
    readiness: AndroidBlockingDialogReadinessResult,
    afterAction: AndroidAfterActionRead,
  ) => Promise<TResult>,
  observation?: AndroidObservationAdapter,
): Promise<ReadinessOutcome<TResult>> {
  if (session.lease?.leaseProvider) {
    const readiness = { status: 'clear' } as const;
    const noRead: AndroidAfterActionRead = { read: async () => undefined };
    return { aborted: false, readiness, runtimeResult: await run(readiness, noRead) };
  }
  const readiness = await ensureAndroidBlockingSystemDialogReady({
    session,
    command,
    phase: 'before-command',
    observation,
  });
  // ADR 0014: blocking-dialog recovery is itself device-mutating and expires the
  // frame at its own seam. A ref action admitted against the pre-recovery frame
  // must NOT continue against the recovered UI — abort it through the SHARED
  // admission rejection so the failure shape (reason, ref, currentGeneration,
  // scope, mintedGeneration, hint) is identical to every other expired-frame
  // rejection across platforms. Selector/coordinate actions carry no refContext
  // and re-resolve and continue under their own policy.
  if (options.refContext && readiness.status === 'recovered') {
    const abort = refMutationAdmissionResponse({
      ref: options.refContext.ref,
      mintedGeneration: options.refContext.mintedGeneration,
      staleRefsWarning: options.refContext.staleRefsWarning,
      frame: readRefMutationFrame({
        session,
        ref: options.refContext.ref,
        mintedGeneration: options.refContext.mintedGeneration,
      }),
    });
    if (abort) return { aborted: true, response: abort };
  }
  // A dialog can appear with no adb traffic, so only a read taken after the dispatch can stand in
  // for the after-command read.
  let afterCommandRead: Promise<AndroidBlockingDialogObservation | undefined> | undefined;
  const runtimeResult = await run(readiness, {
    read: () => (afterCommandRead ??= readAndroidAfterActionDialog(session, observation)),
  });
  await ensureAndroidBlockingSystemDialogReady({
    session,
    command,
    phase: 'after-command',
    observation,
    observed: reusableAfterCommandRead(await afterCommandRead),
  });
  return { aborted: false, readiness, runtimeResult };
}

function reusableAfterCommandRead(
  observed: AndroidBlockingDialogObservation | undefined,
): AndroidBlockingDialogObservation | undefined {
  return observed?.status === 'clear' && observed.focusedPackage !== undefined
    ? observed
    : undefined;
}
