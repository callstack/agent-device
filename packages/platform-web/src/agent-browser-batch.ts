import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import { AGENT_BROWSER_DOCTOR_HINT, AGENT_BROWSER_REFUSAL_REASONS } from './agent-browser-tool.ts';
import { isJsonObject } from './json-utils.ts';

type RunBatch = (args: string[], run: { stdin: string }) => Promise<unknown>;

export type AgentBrowserBatchEntry = {
  command?: unknown;
  success?: unknown;
  result?: unknown;
  error?: unknown;
};

export function isBatchEntry(value: unknown): value is AgentBrowserBatchEntry {
  // An object with no verdict is not an answer about a ref: treated as a failed entry it would
  // silently drop that node's geometry, which reads as "this element has no box".
  return isJsonObject(value) && typeof value.success === 'boolean';
}

/** What follows the pointer move in a click. */
export const CLICK_INPUT: readonly string[][] = [
  ['mouse', 'down'],
  ['mouse', 'up'],
];

/**
 * Moves the pointer to a point and sends what follows, as one batch that opens with a window
 * check. The browser drops input outside its window without an error, so `--bail` stops there.
 * Answers how many pointer commands were sent.
 */
export async function sendPointerInput(
  run: RunBatch,
  x: number,
  y: number,
  after: readonly string[][],
): Promise<number> {
  const [left, top] = [Math.round(x), Math.round(y)];
  const inside = `${left} >= 0 && ${top} >= 0 && ${left} < innerWidth && ${top} < innerHeight`;
  const check = `if (!(${inside})) throw new Error('outside the ' + innerWidth + 'x' + innerHeight + ' window')`;
  const commands = [['eval', check], ['mouse', 'move', String(left), String(top)], ...after];
  const data = await run(['batch', '--bail'], { stdin: JSON.stringify(commands) });
  const entries = Array.isArray(data) ? data.filter(isBatchEntry) : [];
  const failed = entries.find((entry) => !entry.success);
  if (!failed && entries.length === commands.length) return commands.length - 1;
  const refused = failed !== undefined && failed === entries[0];
  const sent = entries.slice(1).filter((entry) => entry.success).length;
  const error = new AppError(
    'COMMAND_FAILED',
    refused
      ? `No pointer input was sent: (${x}, ${y}) did not pass the check that it is inside the browser window`
      : 'agent-browser pointer input failed',
    {
      agentBrowserError: failed?.error,
      hint: AGENT_BROWSER_DOCTOR_HINT,
      ...(refused && {
        reason: AGENT_BROWSER_REFUSAL_REASONS.windowCheckFailed.reason,
        dispatched: 'no',
        hint: 'Scroll the point into view, or run snapshot -i and use the element @ref (click, hover or fill @eN), which scrolls to it.',
      }),
    },
  );
  throw discloseDispatchAfterSteps(error, sent);
}
