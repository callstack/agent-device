import type { MaestroCommand, MaestroProgram, MaestroRunFlowCondition } from './program-ir.ts';

type ContainerCommandKind = 'runFlow' | 'repeat' | 'retry';

/** Keyed by every step kind that holds no nested commands, so a new kind must declare its need. */
const STEP_NEEDS_DEVICE = {
  evalScript: false,
  runScript: false,
  assertTrue: false,
  launchApp: true,
  tapOn: true,
  doubleTapOn: true,
  longPressOn: true,
  swipe: true,
  inputText: true,
  eraseText: true,
  openLink: true,
  assertVisible: true,
  assertNotVisible: true,
  extendedWaitUntil: true,
  takeScreenshot: true,
  scroll: true,
  scrollUntilVisible: true,
  hideKeyboard: true,
  pressKey: true,
  back: true,
  waitForAnimationToEnd: true,
  stopApp: true,
  killApp: true,
  setPermissions: true,
  clearState: true,
} as const satisfies Record<Exclude<MaestroCommand['kind'], ContainerCommandKind>, boolean>;

/** Whether running the program, its hooks included, can reach a device. */
export function maestroProgramNeedsDevice(program: MaestroProgram): boolean {
  return [
    ...(program.config.onFlowStart ?? []),
    ...program.commands,
    ...(program.config.onFlowComplete ?? []),
  ].some(commandNeedsDevice);
}

function commandNeedsDevice(command: MaestroCommand): boolean {
  switch (command.kind) {
    case 'runFlow':
      // An included file loads only at run time, so its steps are unknown here.
      return (
        command.include.kind === 'file' ||
        conditionNeedsDevice(command.when) ||
        command.include.commands.some(commandNeedsDevice)
      );
    case 'repeat':
      return conditionNeedsDevice(command.while) || command.commands.some(commandNeedsDevice);
    case 'retry':
      return command.commands.some(commandNeedsDevice);
    default:
      return STEP_NEEDS_DEVICE[command.kind];
  }
}

/** A platform or value condition reads no device; a visibility condition observes the screen. */
function conditionNeedsDevice(condition: MaestroRunFlowCondition | undefined): boolean {
  return condition?.visible !== undefined || condition?.notVisible !== undefined;
}
