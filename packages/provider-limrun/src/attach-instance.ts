import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { awaitLimrunWithinBudget } from './lifecycle-budget.ts';

const LIMRUN_ATTACH_REASONS = {
  // An existing instance accepted no connection, most likely because it was stopped.
  unanswered: { reason: 'limrun_attach_unanswered' },
} as const satisfies ReasonTable<'limrun provider'>;

const ATTACH_BUDGET_MS = 10_000;

/**
 * Bounds the first connection to an instance this runtime did not create. The SDK's Android connect
 * never settles when its first handshake fails, which is what a stopped instance answers with.
 */
export async function awaitLimrunAttach<Client extends { disconnect(): void }>(
  connecting: Promise<Client>,
): Promise<Client> {
  const answer = await awaitLimrunWithinBudget(connecting, ATTACH_BUDGET_MS);
  if (answer.ok) return answer.value;
  // A connection that still opens would keep a device awake that nothing uses.
  void connecting.then((client) => client.disconnect()).catch(() => undefined);
  throw new AppError(
    'COMMAND_FAILED',
    'Could not connect to the Limrun device. It was most likely stopped, for example after being idle.',
    {
      reason: LIMRUN_ATTACH_REASONS.unanswered.reason,
      hint: 'If you booked the device, run agent-device disconnect, then connect again to book a new one. Otherwise check that the instance is running and that the LIM_IOS_INSTANCE or LIM_ANDROID_INSTANCE variables name it.',
    },
    'error' in answer ? answer.error : undefined,
  );
}
