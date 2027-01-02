import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { awaitLimrunWithinBudget } from './lifecycle-budget.ts';

const LIMRUN_ATTACH_REASONS = {
  // An existing Android instance did not answer in time, most likely because it was stopped.
  unanswered: { reason: 'limrun_attach_unanswered' },
} as const satisfies ReasonTable<'limrun provider'>;

const ATTACH_BUDGET_MS = 45_000;

/**
 * Bounds the first connection to an existing Android instance. The SDK's Android connect never settles
 * when its first handshake fails, which is what a stopped instance answers with.
 */
export async function awaitLimrunAttach<Client extends { disconnect(): void }>(
  connecting: Promise<Client>,
  options?: { holdsProcess?: boolean },
): Promise<Client> {
  const answer = await awaitLimrunWithinBudget(connecting, ATTACH_BUDGET_MS, options);
  if (answer.ok) return answer.value;
  if ('rejected' in answer) throw answer.error;
  // A connection that still opens would keep a device awake that nothing uses.
  void connecting.then((client) => client.disconnect()).catch(() => undefined);
  throw new AppError(
    'COMMAND_FAILED',
    'The Limrun device did not answer. It was most likely stopped, for example after being idle. A wrong token or a network problem looks the same.',
    {
      reason: LIMRUN_ATTACH_REASONS.unanswered.reason,
      hint: 'Run disconnect and connect again with the same options, such as --session. If LIM_ANDROID_INSTANCE_* variables name the device, set them to a running one first.',
    },
  );
}
