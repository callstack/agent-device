import { setTimeout as sleep } from 'node:timers/promises';
import type { WebTextEntryOptions } from '@agent-device/contracts/web-provider';
import {
  AppError,
  createRequestCanceledError,
  discloseDispatchAfterSteps,
} from '@agent-device/kernel/errors';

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
  sendTextEntry: (
    send: RunJson,
    userCommand: 'fill' | 'type',
    command: readonly string[],
  ) => Promise<void>,
  runJson: RunJson,
  userCommand: 'fill' | 'type',
  firstCommand: readonly string[],
  text: string,
  { delayMs = 0, signal }: WebTextEntryOptions = {},
): Promise<void> {
  const send: RunJson = (args, run) => runJson(args, { ...run, signal });
  const [first = '', ...rest] = delayMs > 0 ? Array.from(text) : [text];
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
