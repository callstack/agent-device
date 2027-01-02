import type { AimedPoint } from '@agent-device/contracts/interactor-types';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import { AGENT_BROWSER_DOCTOR_HINT, AGENT_BROWSER_REFUSAL_REASONS } from './agent-browser-tool.ts';
import { isJsonObject } from './json-utils.ts';

export type AgentBrowserBatchEntry = {
  command?: unknown;
  success: boolean;
  result?: unknown;
  error?: unknown;
};

export function isBatchEntry(value: unknown): value is AgentBrowserBatchEntry {
  // An object with no verdict is not an answer about a ref: treated as a failed entry it would
  // silently drop that node's geometry, which reads as "this element has no box".
  return isJsonObject(value) && typeof value.success === 'boolean';
}

/** The echo as the backend printed it, which for these commands is exactly the array that was sent. */
export function sameBatchCommand(
  echoed: unknown,
  command: readonly string[] | undefined,
): echoed is readonly string[] {
  return (
    command !== undefined &&
    Array.isArray(echoed) &&
    echoed.length === command.length &&
    echoed.every((token, index) => token === command[index])
  );
}

/** What follows the pointer move in a click. */
export const CLICK_INPUT: readonly string[][] = [
  ['mouse', 'down'],
  ['mouse', 'up'],
];

/**
 * Moves the pointer to a point and sends what follows. The browser drops input outside its window
 * without an error, so one batch opens with a window check and `--bail` stops there. Only then,
 * with nothing sent, does the point's element handle act. Answers how many commands were sent.
 */
export async function sendPointerInput(
  run: (args: string[], run?: { stdin: string }) => Promise<unknown>,
  { x, y, ref }: AimedPoint,
  input: readonly string[][],
  refVerb?: 'click' | 'hover',
): Promise<number> {
  const [left, top] = [Math.round(x), Math.round(y)];
  // Read from `window`: a page's own top-level `const innerHeight` shadows the bare name.
  const inside = `${left} >= 0 && ${top} >= 0 && ${left} < window.innerWidth && ${top} < window.innerHeight`;
  const check = `if (!(${inside})) throw new Error('outside the ' + window.innerWidth + 'x' + window.innerHeight + ' window')`;
  const commands = [['eval', check], ['mouse', 'move', String(left), String(top)], ...input];
  const data = await run(['batch', '--bail'], { stdin: JSON.stringify(commands) });
  const entries: unknown[] = Array.isArray(data) ? data : [];
  const stopped = entries.findIndex((entry) => !(isBatchEntry(entry) && entry.success));
  if (stopped < 0 && entries.length === commands.length) return commands.length - 1;
  const failed = entries[stopped];
  const refused = stopped === 0 && isBatchEntry(failed);
  if (refused && ref && refVerb) {
    await run([refVerb, `@${ref}`]);
    return 1;
  }
  const error = new AppError(
    'COMMAND_FAILED',
    refused
      ? `No pointer input was sent to (${x}, ${y}): it did not pass the check that it is inside the browser window`
      : 'agent-browser pointer input failed',
    {
      agentBrowserError: isBatchEntry(failed) ? failed.error : undefined,
      hint: AGENT_BROWSER_DOCTOR_HINT,
      ...(refused && {
        reason: AGENT_BROWSER_REFUSAL_REASONS.windowCheckFailed.reason,
        dispatched: 'no',
        hint: 'Scroll the target into view, then target it again.',
      }),
    },
  );
  const sent = (stopped < 0 ? entries.length : stopped) - 1;
  throw discloseDispatchAfterSteps(error, Math.max(0, sent));
}
