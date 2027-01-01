import type { MetroReloadResult } from '@agent-device/contracts/remote';
import type { CommandName } from '@agent-device/command-surface';
import type { CliOutputFormatter, CliOutput } from '../output-common.ts';

function metroCliOutput(params: { result: unknown; action?: string }): CliOutput {
  return {
    data: params.result,
    text:
      params.action === 'reload'
        ? reloadText(params.result as MetroReloadResult)
        : JSON.stringify(params.result, null, 2),
  };
}

function reloadText({ unconfirmed, reloadUrl }: MetroReloadResult): string {
  return unconfirmed
    ? 'Reload sent. Metro did not confirm that an app is connected.'
    : `Reloaded React Native apps via ${reloadUrl}`;
}

export const metroCliOutputFormatters = {
  metro: ({ input, result }) =>
    metroCliOutput({ result, action: input.action as string | undefined }),
} as const satisfies Partial<Record<CommandName, CliOutputFormatter>>;
