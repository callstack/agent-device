import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { LimrunDeviceSession } from './device-session.ts';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';

/** Why reading app state from a Limrun instance failed. */
const LIMRUN_APP_STATE_REASONS = {
  // The instance stopped answering, so its app state cannot be read.
  instanceUnreachable: { reason: 'limrun_instance_unreachable' },
} as const satisfies ReasonTable<'limrun provider'>;

/**
 * Android reads the foreground app, and a read that names an app answers it only while it is the
 * foreground app: nothing else on a remote instance proves how an app out of the foreground ended.
 * Limrun exposes no foreground bundle id on iOS, so an iOS read only proves the instance still
 * answers: its empty result leaves the session record to name the app, and a failure stops that
 * record answering for an instance that is gone.
 */
export async function readLimrunAppState(
  session: LimrunDeviceSession | undefined,
  app: string | undefined,
  signal: AbortSignal,
): Promise<AppStateRuntimeResult> {
  signal.throwIfAborted();
  if (!session) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Limrun appstate requires an active provider session',
      { reason: PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason },
    );
  }
  if (session.platform === 'ios') {
    await confirmLimrunIosInstanceAnswers(session, signal);
    return {};
  }
  const state = await session.getForegroundApp(signal);
  signal.throwIfAborted();
  if (app !== undefined) {
    return state?.appId === app ? { package: app, activity: state?.activity } : {};
  }
  return { package: state?.appId, activity: state?.activity };
}

async function confirmLimrunIosInstanceAnswers(
  session: LimrunDeviceSession,
  signal: AbortSignal,
): Promise<void> {
  try {
    await awaitWithSignal(session.listApps(), signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new AppError(
      'COMMAND_FAILED',
      'Could not confirm that the Limrun iOS instance is running, so its app state is unknown.',
      {
        reason: LIMRUN_APP_STATE_REASONS.instanceUnreachable.reason,
        hint: 'Retry appstate. If it keeps failing, the instance may have been terminated: run connect limrun and open again.',
      },
      error,
    );
  }
}
