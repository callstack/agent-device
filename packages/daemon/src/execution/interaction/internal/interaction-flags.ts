import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { CommandFlags } from '@agent-device/contracts/command';
import type { SettleParams } from '@agent-device/contracts/interaction';
import { validateSelectorExpression } from '@agent-device/selectors';
import { interactionErrorResponse } from './interaction-response.ts';

export function settleFlagGuardResponse(
  command: string,
  flags: CommandFlags | undefined,
): DaemonResponse | null {
  if (!flags) return null;
  if (flags.settle !== true) return orphanedSettleFlagsResponse(command, flags);
  return invalidSettleIgnoreResponse(command, flags.settleIgnore);
}

function orphanedSettleFlagsResponse(command: string, flags: CommandFlags): DaemonResponse | null {
  const orphaned: string[] = [];
  if (flags.settleQuietMs !== undefined) orphaned.push('--settle-quiet');
  if (flags.settleIgnore !== undefined) orphaned.push('--settle-ignore');
  if (orphaned.length === 0) return null;
  return interactionErrorResponse(
    'INVALID_ARGS',
    `${command}: ${orphaned.join(', ')} require${orphaned.length === 1 ? 's' : ''} --settle.`,
    { dispatched: 'no' },
  );
}

function invalidSettleIgnoreResponse(
  command: string,
  selector: string | undefined,
): DaemonResponse | null {
  if (selector === undefined) return null;
  try {
    validateSelectorExpression(selector);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return interactionErrorResponse(
      'INVALID_ARGS',
      `${command}: invalid --settle-ignore selector: ${reason}`,
      { dispatched: 'no' },
    );
  }
}

export function readSettleRequest(flags: CommandFlags | undefined): SettleParams | undefined {
  if (flags?.settle !== true) return undefined;
  return {
    ...(flags.settleQuietMs !== undefined ? { quietMs: flags.settleQuietMs } : {}),
    ...(flags.settleIgnore !== undefined ? { ignoreSelector: flags.settleIgnore } : {}),
    ...(flags.timeoutMs !== undefined ? { timeoutMs: flags.timeoutMs } : {}),
  };
}
