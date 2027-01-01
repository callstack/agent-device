import { setTimeout as sleep } from 'node:timers/promises';
import type { WebTextEntryOptions } from '@agent-device/contracts/web-provider';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';
import { isBatchEntry, sameBatchCommand } from './agent-browser-pointer.ts';
import { AGENT_BROWSER_DOCTOR_HINT, AGENT_BROWSER_REFUSAL_REASONS } from './agent-browser-tool.ts';

const AGENT_BROWSER = 'agent-browser';

type RunJson = (
  args: string[],
  run?: { signal?: AbortSignal; stdin?: string; textEntryLabel?: string },
) => Promise<unknown>;

/**
 * Sends caller text at once, or one character per send with a pause between two when `delayMs` is
 * positive. `firstCommand` takes the first send and its field keeps the focus for the rest. The
 * native `fill` inserts its text, so its rest is inserted too: `keyboard type` would press a tab or
 * a newline as a key. One `batch` with `wait` entries would put the whole text under a single
 * backend timeout and could not tell how much of it was typed before a failure or a cancel.
 */
export async function sendPacedText(
  runJson: RunJson,
  userCommand: 'fill' | 'type',
  firstCommand: readonly string[],
  text: string,
  { delayMs = 0, signal }: WebTextEntryOptions = {},
): Promise<void> {
  const send: RunJson = (args, run) => runJson(args, { ...run, signal });
  const [first = '', ...rest] = delayMs > 0 ? splitTypedCharacters(text) : [text];
  const restCommand = firstCommand[0] === 'fill' ? ['keyboard', 'inserttext'] : firstCommand;
  let dispatchedSteps = 0;
  try {
    await sendTextEntry(send, userCommand, [...firstCommand, first]);
    dispatchedSteps += 1;
    for (const character of rest) {
      await sleep(delayMs, undefined, { signal });
      await sendTextEntry(send, userCommand, [...restCommand, character]);
      dispatchedSteps += 1;
    }
  } catch (error) {
    // A canceled pause rejects with an AbortError. The signal's own reason is shared by the whole
    // request, so the count goes on a new error.
    const failure =
      !(error instanceof AppError) && signal?.aborted
        ? createRequestCanceledError(
            signal.reason instanceof AppError ? signal.reason.details : undefined,
            error,
          )
        : error;
    throw discloseDispatchAfterSteps(failure, dispatchedSteps);
  }
}

/** A Windows line ending is one line break, so its two characters are never sent apart. */
function splitTypedCharacters(text: string): string[] {
  return text.match(/\r\n|[\s\S]/gu) ?? [];
}

/**
 * Sends one command that carries caller text (`fill`, `keyboard type`) as a one-entry `batch` read
 * from stdin. The text is often a password, so it must stay out of the backend's argv, which every
 * host user can read from the process table, and out of `details.args` on a failure. The backend
 * exits non-zero for a failed entry and still prints the entry list, so the entry's own `success`
 * verdict decides the outcome. `userCommand` names the agent-device command the user ran, which
 * the failure hint tells them to retry: a coordinate `fill` sends `keyboard type` underneath.
 */
async function sendTextEntry(
  send: RunJson,
  userCommand: 'fill' | 'type',
  command: readonly string[],
): Promise<void> {
  const commandName = command[0] ?? 'batch';
  const label = `agent-browser ${command.slice(0, commandName === 'keyboard' ? 2 : 1).join(' ')}`;
  const data = await send(['batch'], {
    stdin: JSON.stringify([command]),
    textEntryLabel: label,
  });
  const entry: unknown = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
  if (!isBatchEntry(entry) || !sameBatchCommand(entry.command, command)) {
    throw new AppError('COMMAND_FAILED', `${label} returned an unusable result`, {
      cmd: AGENT_BROWSER,
      args: ['batch'],
      command: commandName,
      reason: AGENT_BROWSER_REFUSAL_REASONS.textEntryResultUnusable.reason,
      hint: AGENT_BROWSER_DOCTOR_HINT,
    });
  }
  if (entry.success) return;
  // The backend's own error text is not carried: nothing proves it does not quote the text.
  const target = commandName === 'fill' ? ` for ${command[1]}` : '';
  throw new AppError('COMMAND_FAILED', `${label} failed${target}`, {
    cmd: AGENT_BROWSER,
    args: ['batch'],
    command: commandName,
    reason: AGENT_BROWSER_REFUSAL_REASONS.textEntryFailed.reason,
    // The backend ran and refused this entry, so its install is not the suspect.
    hint:
      userCommand === 'fill'
        ? 'The page refused this text entry: the field may have changed or gone. Run snapshot -i again and retry fill with the ref it reports.'
        : 'The page refused this text entry: the focused field may have changed or gone. Focus the field again (click it) and retry type.',
  });
}
