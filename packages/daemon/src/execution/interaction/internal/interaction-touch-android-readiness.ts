import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  ensureAndroidBlockingSystemDialogReady,
  readAndroidSessionAppFocusedWithoutDialog,
  type AndroidBlockingDialogReadinessResult,
} from '../../android-system-dialog.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { readRefMutationFrame } from '../../../core/ref-frame.ts';
import { refMutationAdmissionResponse } from './interaction-ref-policy.ts';
import type { AndroidObservationAdapter } from '@agent-device/contracts/android-observation';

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
 * `proveSessionAppFocused` takes one read. When it returns true, that read proved no blocking dialog
 * and the session app focused, and the after-command check does not read again.
 */
export type AndroidAfterActionRead = {
  proveSessionAppFocused(): Promise<boolean>;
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
    const unproven: AndroidAfterActionRead = { proveSessionAppFocused: async () => false };
    return { aborted: false, readiness, runtimeResult: await run(readiness, unproven) };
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
  let afterCommandProven = false;
  const runtimeResult = await run(readiness, {
    async proveSessionAppFocused() {
      afterCommandProven = await readAndroidSessionAppFocusedWithoutDialog(session, observation);
      return afterCommandProven;
    },
  });
  // A dialog can appear with no adb traffic, so only a read taken after the dispatch can stand in
  // for this check.
  if (!afterCommandProven) {
    await ensureAndroidBlockingSystemDialogReady({
      session,
      command,
      phase: 'after-command',
      observation,
    });
  }
  return { aborted: false, readiness, runtimeResult };
}
