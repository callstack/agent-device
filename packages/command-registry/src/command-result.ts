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
  ActionButtonCommandResult,
  AppSwitcherCommandResult,
  BackCommandResult,
  FoldCommandResult,
  HardwareButtonCommandResult,
  HomeCommandResult,
  LockScreenCommandResult,
  OrientationCommandResult,
  ShakeCommandResult,
  TvRemoteCommandResult,
} from '@agent-device/contracts/navigation';
import type {
  ClickCommandResponseData,
  FillCommandResponseData,
  FindCommandResponseData,
  HoverCommandResponseData,
  LongPressCommandResponseData,
  PressCommandResponseData,
} from '@agent-device/contracts/interaction';
import type { ClipboardCommandResult } from '@agent-device/contracts/clipboard';
import type { KeyboardCommandResult } from '@agent-device/contracts/keyboard';
import type { VoiceOverResult } from '@agent-device/contracts/voiceover';
import type { ScrollCommandResult } from '@agent-device/contracts/scroll-command';
import type { WaitCommandResult } from '@agent-device/contracts/wait';
import type { DoctorCommandResult } from '@agent-device/contracts/observability';
import type { RecordingCommandResult, TraceCommandResult } from '@agent-device/contracts/recording';
import type { ReplayCommandResult, ReplaySuiteResult } from '@agent-device/contracts/replay';

/**
 * A subset of commands with closed result types. Unlisted commands fall back to
 * `Record<string, unknown>` in {@link CommandResult}.
 */
export interface CommandResultMap {
  'action-button': ActionButtonCommandResult;
  'app-switcher': AppSwitcherCommandResult;
  appstate: AppStateCommandResult;
  audit: AuditSnapshotCommandResult;
  back: BackCommandResult;
  boot: BootCommandResult;
  click: ClickCommandResponseData;
  clipboard: ClipboardCommandResult;
  diff: DiffSnapshotCommandResult;
  doctor: DoctorCommandResult;
  fill: FillCommandResponseData;
  find: FindCommandResponseData;
  fold: FoldCommandResult;
  'hardware-button': HardwareButtonCommandResult;
  home: HomeCommandResult;
  hover: HoverCommandResponseData;
  keyboard: KeyboardCommandResult;
  'lock-screen': LockScreenCommandResult;
  longpress: LongPressCommandResponseData;
  media: MediaCommandResult;
  mic: { message: string };
  orientation: OrientationCommandResult;
  prepare: PrepareCommandResult;
  press: PressCommandResponseData;
  push: PushCommandResult;
  record: RecordingCommandResult;
  replay: ReplayCommandResult;
  scroll: ScrollCommandResult;
  shake: ShakeCommandResult;
  shutdown: ShutdownCommandResult;
  telephony: TelephonyCommandResult;
  test: ReplaySuiteResult;
  trace: TraceCommandResult;
  'trigger-app-event': TriggerAppEventCommandResult;
  'tv-remote': TvRemoteCommandResult;
  viewport: ViewportCommandResult;
  voiceover: VoiceOverResult;
  wait: WaitCommandResult;
}

/**
 * The result declared in {@link CommandResultMap}, or `Record<string, unknown>` for other commands.
 */
export type CommandResult<N extends string> = N extends keyof CommandResultMap
  ? CommandResultMap[N]
  : Record<string, unknown>;
