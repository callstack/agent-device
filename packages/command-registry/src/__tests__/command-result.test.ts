import type {
  AuditSnapshotCommandResult,
  DiffSnapshotCommandResult,
  ViewportCommandResult,
} from '@agent-device/contracts/capture';
import type {
  MediaCommandResult,
  PrepareCommandResult,
  PushCommandResult,
} from '@agent-device/contracts/command';
import type {
  AppStateCommandResult,
  BootCommandResult,
  ShutdownCommandResult,
  TelephonyCommandResult,
  TriggerAppEventCommandResult,
} from '@agent-device/contracts/device';
import type {
  AppSwitcherCommandResult,
  BackCommandResult,
  HomeCommandResult,
  LockScreenCommandResult,
  OrientationCommandResult,
  ShakeCommandResult,
  TvRemoteCommandResult,
} from '@agent-device/contracts/navigation';
import type { ClipboardCommandResult } from '@agent-device/contracts/clipboard';
import type {
  FillCommandResponseData,
  FindCommandResponseData,
  LongPressCommandResponseData,
  PressCommandResponseData,
} from '@agent-device/contracts/interaction';
import type { KeyboardCommandResult } from '@agent-device/contracts/keyboard';
import type { WaitCommandResult } from '@agent-device/contracts/wait';
import type { DoctorCommandResult } from '@agent-device/contracts/observability';
import type { RecordingCommandResult, TraceCommandResult } from '@agent-device/contracts/recording';
import type { ReplayCommandResult, ReplaySuiteResult } from '@agent-device/contracts/replay';
import { test } from 'vitest';
import type { CommandResult, CommandResultMap } from '../command-result.ts';

/**
 * Exact-equality type predicate (invariant in both `A` and `B`). A seeded
 * `CommandResult<Name>` must resolve to *exactly* its contract result type — not
 * merely a one-directional assignable supertype. Every `= true` below is enforced by
 * `tsc -b packages/command-registry`: a drifted mapping resolves the predicate to
 * `false`, which `true` is not assignable to. The `void`s exist only because
 * `noUnusedLocals` would otherwise reject the declarations; comparing an all-`true`
 * array against itself at runtime could not fail for any production reason.
 */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

test('seeded CommandResult entries resolve to their existing contract result types', () => {
  const press: Equal<CommandResult<'press'>, PressCommandResponseData> = true;
  const click: Equal<CommandResult<'click'>, PressCommandResponseData> = true;
  const fill: Equal<CommandResult<'fill'>, FillCommandResponseData> = true;
  const longPress: Equal<CommandResult<'longpress'>, LongPressCommandResponseData> = true;
  const find: Equal<CommandResult<'find'>, FindCommandResponseData> = true;
  const boot: Equal<CommandResult<'boot'>, BootCommandResult> = true;
  const shutdown: Equal<CommandResult<'shutdown'>, ShutdownCommandResult> = true;
  const viewport: Equal<CommandResult<'viewport'>, ViewportCommandResult> = true;
  const home: Equal<CommandResult<'home'>, HomeCommandResult> = true;
  const back: Equal<CommandResult<'back'>, BackCommandResult> = true;
  const orientation: Equal<CommandResult<'orientation'>, OrientationCommandResult> = true;
  const appSwitcher: Equal<CommandResult<'app-switcher'>, AppSwitcherCommandResult> = true;
  const clipboard: Equal<CommandResult<'clipboard'>, ClipboardCommandResult> = true;
  const appstate: Equal<CommandResult<'appstate'>, AppStateCommandResult> = true;
  const keyboard: Equal<CommandResult<'keyboard'>, KeyboardCommandResult> = true;
  const tvRemote: Equal<CommandResult<'tv-remote'>, TvRemoteCommandResult> = true;
  const telephony: Equal<CommandResult<'telephony'>, TelephonyCommandResult> = true;
  const shake: Equal<CommandResult<'shake'>, ShakeCommandResult> = true;
  const lockScreen: Equal<CommandResult<'lock-screen'>, LockScreenCommandResult> = true;
  const media: Equal<CommandResult<'media'>, MediaCommandResult> = true;
  const wait: Equal<CommandResult<'wait'>, WaitCommandResult> = true;
  const prepare: Equal<CommandResult<'prepare'>, PrepareCommandResult> = true;
  const push: Equal<CommandResult<'push'>, PushCommandResult> = true;
  const triggerAppEvent: Equal<
    CommandResult<'trigger-app-event'>,
    TriggerAppEventCommandResult
  > = true;
  const doctor: Equal<CommandResult<'doctor'>, DoctorCommandResult> = true;
  const audit: Equal<CommandResult<'audit'>, AuditSnapshotCommandResult> = true;
  const diff: Equal<CommandResult<'diff'>, DiffSnapshotCommandResult> = true;
  const replay: Equal<CommandResult<'replay'>, ReplayCommandResult> = true;
  const replayTest: Equal<CommandResult<'test'>, ReplaySuiteResult> = true;
  const record: Equal<CommandResult<'record'>, RecordingCommandResult> = true;
  const trace: Equal<CommandResult<'trace'>, TraceCommandResult> = true;
  void [
    press,
    click,
    fill,
    longPress,
    find,
    boot,
    shutdown,
    viewport,
    home,
    back,
    orientation,
    appSwitcher,
    clipboard,
    appstate,
    keyboard,
    tvRemote,
    telephony,
    shake,
    lockScreen,
    media,
    wait,
    prepare,
    push,
    triggerAppEvent,
    doctor,
    audit,
    diff,
    replay,
    replayTest,
    record,
    trace,
  ];
});

test('unmigrated commands fall back to the untyped Record bag, keeping the union total', () => {
  const unknown: Equal<CommandResult<'__unmigrated__'>, Record<string, unknown>> = true;
  // A seeded name narrows away from the bare Record bag.
  const seededIsNotRecord: Equal<CommandResult<'press'>, Record<string, unknown>> = false;
  void [unknown, seededIsNotRecord];
});

test('CommandResultMap is seeded only from already-existing contract result types', () => {
  const keys: Equal<
    keyof CommandResultMap,
    | 'press'
    | 'click'
    | 'fill'
    | 'longpress'
    | 'hover'
    | 'find'
    | 'boot'
    | 'shutdown'
    | 'viewport'
    | 'home'
    | 'back'
    | 'orientation'
    | 'app-switcher'
    | 'action-button'
    | 'hardware-button'
    | 'fold'
    | 'clipboard'
    | 'appstate'
    | 'keyboard'
    | 'voiceover'
    | 'tv-remote'
    | 'telephony'
    | 'shake'
    | 'lock-screen'
    | 'media'
    | 'wait'
    | 'scroll'
    | 'prepare'
    | 'push'
    | 'mic'
    | 'trigger-app-event'
    | 'doctor'
    | 'audit'
    | 'diff'
    | 'replay'
    | 'test'
    | 'record'
    | 'trace'
  > = true;
  void keys;
});
