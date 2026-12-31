import type { MaestroRuntimeCommand } from './engine-types.ts';

/**
 * Whether `Orchestra.executeCommand` returns `mutating` for the command (Maestro 2.5.1, a4c7c95f).
 * Maestro counts scripts and animation waits, although they do not touch the device.
 */
const MAESTRO_COMMAND_IS_INTERACTION = {
  launchApp: true,
  stopApp: true,
  killApp: true,
  setPermissions: true,
  clearState: true,
  openLink: true,
  tapOn: true,
  doubleTapOn: true,
  longPressOn: true,
  swipe: true,
  inputText: true,
  eraseText: true,
  scroll: true,
  scrollUntilVisible: true,
  hideKeyboard: true,
  pressKey: true,
  back: true,
  waitForAnimationToEnd: true,
  runScript: true,
  evalScript: true,
  takeScreenshot: false,
  assertVisible: false,
  assertNotVisible: false,
  assertTrue: false,
  extendedWaitUntil: false,
} satisfies Record<MaestroRuntimeCommand['kind'], boolean>;

export type MaestroInteractionClock = ReturnType<typeof createMaestroInteractionClock>;

/** Owns the time of the last interaction, as `Orchestra.timeMsOfLastInteraction` does. */
export function createMaestroInteractionClock(now: () => number) {
  let lastInteractionAt = now();
  let interactions = 0;
  const record = (): void => {
    lastInteractionAt = now();
    interactions += 1;
  };
  return {
    get interactions(): number {
      return interactions;
    },
    /** Call only after success: a command that throws is not an interaction. */
    commandCompleted(kind: MaestroRuntimeCommand['kind']): void {
      if (MAESTRO_COMMAND_IS_INTERACTION[kind]) record();
    },
    /** A flow, repeat, or retry is an interaction when its body contained one. */
    bodyCompleted(interactionsAtStart: number): void {
      if (interactions !== interactionsAtStart) record();
    },
    /** What is left of a default wait that counts from the last interaction. */
    remaining(timeoutMs: number): number {
      return Math.max(0, timeoutMs - (now() - lastInteractionAt));
    },
  };
}
