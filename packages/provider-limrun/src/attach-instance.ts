import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { LIMRUN_INSTANCE_REASONS } from './instance-error-scrubbing.ts';

const LIMRUN_ATTACH_REASONS = {
  // An existing Android instance refused or did not answer a new connection, most likely because it was stopped.
  unanswered: { reason: 'limrun_attach_unanswered' },
} as const satisfies ReasonTable<'limrun provider'>;

/** Names a failed first connection to an existing Android instance. The SDK bounds the handshake itself. */
export async function awaitLimrunAttach<Client>(connecting: Promise<Client>): Promise<Client> {
  try {
    return await connecting;
  } catch (error) {
    // A malformed instance URL fails as a TypeError or a SyntaxError, before the SDK connects.
    if (error instanceof TypeError || error instanceof SyntaxError) throw error;
    if (
      error instanceof AppError &&
      error.details?.reason === LIMRUN_INSTANCE_REASONS.proxyFailed.reason
    ) {
      throw error;
    }
    throw new AppError(
      'COMMAND_FAILED',
      'The Limrun device did not answer. It was most likely stopped, for example after being idle. A wrong token or a network problem looks the same.',
      {
        reason: LIMRUN_ATTACH_REASONS.unanswered.reason,
        hint: 'Run disconnect and connect again with the same options, such as --session. If LIM_ANDROID_INSTANCE_* variables name the device, set them to a running one first.',
      },
      error,
    );
  }
}
