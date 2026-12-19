import type {
  AndroidBlockingDialogObservation,
  AndroidObservationAdapter,
} from '@agent-device/contracts/android-observation';
import {
  getRequestSignal,
  throwIfRequestExecutionDeadlineExceeded,
} from '@agent-device/host-kit/request';
import { sleep } from '@agent-device/host-kit/retry';
import { AppError } from '@agent-device/kernel/errors';
import {
  detectAndroidEscapeSurface,
  looksLikeAndroidEscapeSurface,
} from '../../android-foreground-surface.ts';
import type { SessionState } from '../../../core/session-state.ts';

const ANDROID_FOCUS_SETTLE_MS = 200;

/**
 * Post-touch escape guard. Throws when a touch left the session app for an escape surface
 * (settings/systemui/launcher), unless an escape surface other than the session app already owned
 * the focus before the dispatch.
 * A raised permission prompt is not an escape: it returns a response warning for `alert` instead.
 */
export async function assertAndroidPressStayedInApp(
  session: SessionState,
  touch: {
    command: string;
    requestId?: string;
    targetLabel: string;
    focusedPackageBefore?: string;
    /** The shared post-dispatch blocking-dialog read. */
    readAfterAction?: () => Promise<AndroidBlockingDialogObservation | undefined>;
  },
  observation?: AndroidObservationAdapter,
): Promise<string | undefined> {
  // CONSERVATIVE: an unread pre-dispatch focus runs the guard; it is no evidence that an escape
  // surface owned the focus. Revisit if every readiness read names the focused package.
  const { focusedPackageBefore } = touch;
  if (
    focusedPackageBefore !== undefined &&
    focusedPackageBefore !== session.appBundleId &&
    looksLikeAndroidEscapeSurface(focusedPackageBefore)
  ) {
    return undefined;
  }
  const startedAt = performance.now();
  const observed = await touch.readAfterAction?.();
  if (
    observed?.status === 'clear' &&
    observed.focusedPackage !== undefined &&
    observed.focusedPackage === session.appBundleId
  ) {
    // The helper can sample the old window while Android is switching activities.
    const remaining = ANDROID_FOCUS_SETTLE_MS - (performance.now() - startedAt);
    if (remaining > 0) await sleep(remaining, getRequestSignal(touch.requestId));
    throwIfRequestExecutionDeadlineExceeded(touch.requestId);
  }
  const surface = await detectAndroidEscapeSurface(session, observation, {
    skipAppFocusRead: observed !== undefined,
  });
  if (!surface) return undefined;

  if (surface.permissionDialog) {
    return `${touch.command} ${touch.targetLabel} opened an Android permission dialog (${surface.foregroundPackage}) over ${surface.expectedPackage}. ${surface.hint}`;
  }

  throw new AppError(
    'COMMAND_FAILED',
    `${touch.command} ${touch.targetLabel} left ${session.appBundleId} and foregrounded ${surface.foregroundPackage}. The tap likely escaped the app.`,
    surface,
  );
}

export function isAndroidEscapeError(error: AppError): boolean {
  return (
    error.code === 'COMMAND_FAILED' &&
    typeof error.details?.expectedPackage === 'string' &&
    typeof error.details?.foregroundPackage === 'string'
  );
}
