import { formatDivergenceActionLabel } from '@agent-device/ad-script';
import type { SessionAction } from '@agent-device/contracts/session';
import { parseFindArgs, splitFindLocator } from '@agent-device/selectors';

export type ReplayReportAction = {
  readonly command: string;
  readonly positionals: readonly string[];
  readonly flags: SessionAction['flags'];
  readonly result?: SessionAction['result'];
  readonly targetEvidence?: SessionAction['targetEvidence'];
  readonly targetEvidences?: SessionAction['targetEvidences'];
};

/** The step label of a replay failure. After its query, a `find` shows only an action that types nothing. */
export function formatReplayReportActionLabel(
  action: Pick<ReplayReportAction, 'command' | 'positionals'>,
): string {
  const { command, positionals } = action;
  if (command !== 'find' || isNonTypingFind(positionals)) {
    return formatDivergenceActionLabel(action);
  }
  const target = positionals.slice(0, splitFindLocator(positionals).queryIndex + 1);
  return `${formatDivergenceActionLabel({ command, positionals: target })} <text>`;
}

function isNonTypingFind(positionals: readonly string[]): boolean {
  try {
    const { action } = parseFindArgs([...positionals]);
    return action !== 'fill' && action !== 'type';
  } catch {
    return false;
  }
}
