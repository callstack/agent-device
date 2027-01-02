import type { SnapshotCaptureAnnotations } from './snapshot-capture-annotations.ts';
import type { ScreenshotScreenMask, SimulatorCaptureSource } from './screenshot.ts';
import type { AppStateRuntimeResult } from './app-state-runtime.ts';
import type { KeyboardPress, KeyboardReturnKey } from './keyboard.ts';
import type { VoiceOverResult } from './voiceover.ts';
import type { ElementTextTarget } from './element-text-target.ts';
import type { BackMode } from './back-mode.ts';
import type { IosSystemSurfaceProvenance } from './ios-system-surface.ts';
import type { DeviceRotation, LockScreenState } from './device-rotation.ts';
import type { FillTargetIdentityEvidence, FillUnconfirmedVerification } from './fill-evidence.ts';
import type { ScrollDirection } from './scroll-gesture.ts';
import type { ScrollExecutionOptions } from './scroll-command.ts';
import type { TvRemoteButton } from './tv-remote.ts';
import type { GesturePlan, GestureViewportScope } from './gesture-plan-types.ts';
import type { ReadSettingResult, SettingOptions } from './settings.ts';
import type { ReadableSetting } from './settings-catalog.ts';
import type { SessionSurface } from './session-surface.ts';
import type { InteractorSnapshotCapture } from './snapshot-types.ts';
import type { RunnerLogicalLeaseContext } from './runner-lease-context.ts';
import type {
  IosAcquisitionProducer,
  IosSnapshotAcquisitionFacts,
  IosSnapshotComparisonIdentity,
} from './ios-snapshot.ts';
import type {
  PresentedSurface,
  RawSnapshotNode,
  Point,
  Rect,
  IosTargetActivation,
  SnapshotKeyboardBandFact,
  SnapshotOptions as BaseSnapshotOptions,
} from '@agent-device/kernel/snapshot';
import type { SnapshotProvenance } from '@agent-device/contracts/snapshot-model';

export type RunnerContext = {
  requestId?: string;
  signal?: AbortSignal;
  appBundleId?: string;
  surface?: SessionSurface;
  verbose?: boolean;
  logPath?: string;
  traceLogPath?: string;
  iosXctestrunFile?: string;
  iosXctestDerivedDataPath?: string;
  iosXctestEnvDir?: string;
  runnerLeaseContext?: RunnerLogicalLeaseContext;
};

/** Subset of {@link RunnerContext} forwarded to runner command invocations. */
export type RunnerCallOptions = Pick<
  RunnerContext,
  | 'signal'
  | 'verbose'
  | 'logPath'
  | 'traceLogPath'
  | 'requestId'
  | 'surface'
  | 'iosXctestrunFile'
  | 'iosXctestDerivedDataPath'
  | 'iosXctestEnvDir'
  | 'runnerLeaseContext'
>;

export type { BackMode };

export type ScreenshotOptions = {
  appBundleId?: string;
  pixelDensity?: number;
  screenMask?: ScreenshotScreenMask;
  fullscreen?: boolean;
  normalizeStatusBar?: boolean;
  stabilize?: boolean;
  surface?: SessionSurface;
  skipIosSimulatorBootCheck?: boolean;
  captureBackend?: 'runner';
};

/**
 * What the capture owner observed while writing the image. `displayRotation` is the rotation the display
 * rendered the pixels in, so a landscape value pairs with a landscape image; it is absent when the
 * owner has no rotation reading it can stand behind for this capture.
 */
export type ScreenshotCaptureFacts = Readonly<{
  displayRotation?: DeviceRotation;
  simulatorCaptureSource?: SimulatorCaptureSource;
  /** Actual physical iOS capture route, including any fallback from CoreDevice to XCTest. */
  iosPhysicalCaptureBackend?: 'coredevice' | 'xctest';
}>;

export type ElementSelectorKey = 'id' | 'label' | 'text' | 'value';

export type ElementSelectorTapOptions = {
  key: ElementSelectorKey;
  value: string;
  allowNonHittableCoordinateFallback?: boolean;
  expectedPoint?: Point;
};

/** Text-input geometry from the capture that measured the tap point; the native owner decides admission. */
export type CoordinateTapTextInputEvidence = Readonly<{
  targetBundleId: string;
  point: Point;
  textInputRects: readonly Rect[];
}>;

export type PressPointOptions = Readonly<{
  /** Absence of a receiver probe is not evidence that the caller supplied coordinates. */
  tapOrigin?: 'coordinate' | 'ref-plan';
  button: 'primary' | 'secondary' | 'middle';
  count: number;
  intervalMs: number;
  holdMs: number;
  jitterPx: number;
  doubleTap: boolean;
  surface?: SessionSurface;
  coordinateTapTextInputEvidence?: CoordinateTapTextInputEvidence;
}>;

/**
 * The channel the XCTest runner actually entered text through — the Swift
 * `TextEntryResult.textEntryRoute` (RunnerTests+TextTyping.swift,
 * RunnerTests+SynthesizedTextEntry.swift). Closed set, because the runner is
 * its only producer and the boundary that narrows it
 * (readTypeTextBackendResult, packages/platform-apple/src/interactions.ts) drops a
 * route it cannot name — so a Swift-side addition would silently vanish. The
 * route-parity test in packages/platform-apple/src/interactions.test.ts
 * reads the Swift sources and fails instead.
 */
export const TEXT_ENTRY_ROUTES = [
  'simulator-field-edits',
  'xctest-element',
  'synthesized-first-responder',
  'synthesized-first-responder-replacement',
  'xctest-application-fallback',
  'watch-input-sheet',
] as const;

export type TextEntryRoute = (typeof TEXT_ENTRY_ROUTES)[number];

/**
 * What `Interactor.type` reports back about the entry it performed. Only the
 * Apple runner populates it; every other platform types blind and returns void.
 */
export type TypeTextBackendResult = {
  textEntryRoute?: TextEntryRoute;
};

/**
 * Focus evidence reported by a cloud `fill` before clearing or typing (#1658).
 * The local Apple runner owns this discipline in Swift and reports it as a
 * `textEntryRoute`; a cloud session has no runner,
 * only what its provider will tell it, so it names what it observed instead of
 * which channel it typed through. Listed strongest evidence first:
 *
 * - `focused-element`: after the tap, the element holding text-entry focus is the
 *   one this fill aimed at — positive evidence that THIS field, not merely some
 *   field, took focus. A field that focusing re-laid out still counts.
 * Current cloud fills report `focused-element`, including clear-only fills.
 * There is deliberately no value for "typed without evidence": nothing renders
 * this field, so such a value would reach a caller as an ordinary success and
 * recreate the #1658 silent false success it exists to remove. Every
 * unwitnessed case throws without typing instead —
 *
 * - `text_entry_focus_not_observed`: the tap focused nothing or left the
 *   previous field focused outside the tapped point.
 * - `text_entry_clear_target_unavailable`: the driver cannot report a focused
 *   element reference. An unsupported pre-tap lookup refuses before tapping.
 *
 * Closed set accepted by readFillBackendResult at the touch boundary. It drops
 * values it cannot name.
 */
export const CLOUD_TEXT_ENTRY_READINESS = ['focused-element'] as const;

export type CloudTextEntryReadiness = (typeof CLOUD_TEXT_ENTRY_READINESS)[number];

/**
 * What `Interactor.fill` reports back about the entry it performed. The
 * WebDriver interactor populates `textEntryReadiness`; Android and the Apple
 * runner may return target-bound `verification: 'unconfirmed'` evidence when the
 * field changed but its value cannot confirm the text (app-owned formatting, or
 * an accessibility value that does not echo the entry). The Apple runner
 * carries its own readiness equivalent in Swift.
 */
export type FillBackendResult = FillTargetIdentityEvidence &
  (
    | {
        textEntryReadiness?: CloudTextEntryReadiness;
        verification?: never;
      }
    | ({ textEntryReadiness?: CloudTextEntryReadiness } & FillUnconfirmedVerification)
  );

export type SnapshotOptions = BaseSnapshotOptions & {
  appBundleId?: string;
  signal?: AbortSignal;
  includeRects?: boolean;
  testIdsOnly?: boolean;
  includeHiddenContentHints?: boolean;
  keepVerticalScrollers?: true;
  surface?: SessionSurface;
  /** Internal capture purpose; action outcomes always require the full tree. */
  acquisitionIntent?: 'full' | 'surface-observation';
  /** A stored observation remains current; action and settling captures do not supply this fact. */
  captureBasis?: 'unchanged-since-observation';
  /**
   * A one-off read, such as an open's launch observation. It may use a capture host the session
   * already keeps warm, but it never installs one. It stops one that it started, unless the capture
   * succeeded, even with only system UI in it, and `keepHost` says that the caller's session
   * captures next and owns the host. It starts no re-capture after `settleBy` (epoch ms); only
   * `signal` cancels work already started.
   */
  transient?: Readonly<{ settleBy: number; keepHost?: boolean }>;
  /**
   * The bridge read must prove that `pid`, the owner the caller already named, owns the screen for
   * the whole capture: the read targets that exact process, requires measured full-screen window
   * geometry before and after it, and refuses while a system surface host runs around it, whatever
   * an earlier runner probe said. The caller's fallback refuses instead of reading.
   */
  foregroundOwnerProof?: Readonly<{ pid: number }>;
  /**
   * Capture whichever app owns the screen, with no `appBundleId` given: the source names the owner,
   * reads it under `foregroundOwnerProof`, and reports it as `foregroundOwnerApp`. Nothing is
   * activated; anything it cannot prove refuses with `foregroundOwnerUnprovenError`. It takes no
   * `appBundleId`: a capture that names one refuses.
   */
  attachForegroundOwner?: true;
};

/**
 * What `keyboard status` answers with, discriminated by which owner produced it: Android's IME
 * probe fields, or Apple's keyboard read (visible plus the focused field's return key). The daemon
 * derives the wire `platform` label from `kind` rather than re-deriving it from the device, so an
 * owner can only ever produce its own result shape.
 *
 * `returnKey` is the one field both owners carry, and it is present only on a visible keyboard: a
 * hidden one has no return key, so neither owner reports one. Each owner names the kinds its own
 * reading establishes; neither guesses the other's.
 */
export type KeyboardStatusResult =
  | Readonly<{
      kind: 'ime-probe';
      visible: boolean;
      inputType?: string;
      type?: string;
      inputMethodPackage?: string;
      focusedPackage?: string;
      focusedResourceId?: string;
      inputOwner?: string;
      returnKey?: KeyboardReturnKey;
      returnKeyLabel?: string;
    }>
  | Readonly<{
      kind: 'keyboard';
      visible: boolean;
      /**
       * The kinds the Apple reading can establish. `none` is excluded: this owner reads the keyboard's
       * own controls, which can name a key or fail to identify one, and never establishes that the
       * focused field offers no action (Android's `IME_ACTION_NONE` does). A layout with no return key,
       * such as a number pad, therefore answers `unknown` with no label rather than `none`.
       */
      returnKey?: Exclude<KeyboardReturnKey, 'none'>;
      returnKeyLabel?: string;
    }>;

/**
 * Owner-shaped dismiss evidence, discriminated by which owner produced it: Android's IME probe
 * fields, or iOS's `mechanism` disclosure (#1598), or HarmonyOS's bare acknowledgment (its HDC
 * key press reports nothing beyond success), or Vega's Back result. The daemon derives the wire `platform` label from
 * `kind` rather than re-deriving it from the device, so an owner can only ever produce its own
 * result shape — an android-probe result under an `ios` label is unrepresentable.
 */
export type KeyboardDismissResult =
  | Readonly<{
      kind: 'ime-probe';
      attempts?: number;
      wasVisible?: boolean;
      dismissed?: boolean;
      visible?: boolean;
      inputType?: string;
      type?: string;
      inputMethodPackage?: string;
      focusedPackage?: string;
      focusedResourceId?: string;
      inputOwner?: string;
    }>
  | Readonly<{
      kind: 'mechanism';
      wasVisible?: boolean;
      dismissed?: boolean;
      visible?: boolean;
      mechanism?: string;
    }>
  | Readonly<{ kind: 'acknowledged' }>
  // Vega's Back either closes a keyboard that was open or finds none open, and a keyboard that stays
  // open after Back throws rather than reporting a failed dismissal, so one boolean is the whole fact.
  | Readonly<{ kind: 'vega-back'; dismissed: boolean }>;

/**
 * Only the Apple runner echoes visibility around the return-key press; Android and HarmonyOS
 * acknowledge with no fields beyond success. Kind is owner-specific, not just content-shaped —
 * Android's and HarmonyOS's acknowledgments are structurally identical, so only the discriminant
 * itself tells the daemon which owner actually pressed enter.
 */
export type KeyboardEnterResult =
  | Readonly<{ kind: 'visibility-echo'; visible?: boolean; wasVisible?: boolean }>
  | Readonly<{ kind: 'android-acknowledged' }>
  | Readonly<{ kind: 'harmonyos-acknowledged' }>;

/**
 * Every acquisition carries its provenance pair atomically: the channel alone cannot say who
 * acquired the tree or which guarantees it carries, and `SnapshotProvenance`
 * (`@agent-device/kernel/snapshot`) makes a cross-channel `backend`/`producer` combination
 * fail to compile.
 */
export type SnapshotResult = Omit<InteractorSnapshotCapture, 'backend' | 'nodes'> & {
  nodes?: RawSnapshotNode[];
  testIds?: readonly string[];
  comparisonIdentity?: IosSnapshotComparisonIdentity;
  /**
   * Set when the capture describes an in-place iOS system surface (a web sign-in sheet) presented
   * over the session app rather than the app itself (#2438).
   */
  systemSurface?: IosSystemSurfaceProvenance;
  /**
   * Whether this capture read a modal presentation over the app (#3565), computed by the producer on
   * the acquired tree before any projection. Absent means the producer published no fact at all,
   * which a consumer must treat as `'unknown'`.
   */
  presentedSurface?: PresentedSurface;
  /**
   * Keyboard evidence acquired with this tree: measured `visible`, policy-derived `derived`,
   * additive `visibility-only`, rejected `tree-rejected`, proven `absent`, or unknown `unmeasurable` facts. Measured and
   * derived frames survive projection and take precedence over tree reconstruction. Visibility-only
   * facts carry no band; rejected acquisition geometry stays rejected. Other failed measurements or
   * an omitted fact may use tree geometry, but missing nodes never prove absence.
   * See {@link SnapshotKeyboardBandFact}.
   */
  keyboard?: SnapshotKeyboardBandFact;
  /**
   * Set when this capture's own command had to bring the session app back to the foreground, i.e.
   * something else held it and an earlier observation described that instead (#2682).
   */
  targetActivation?: IosTargetActivation;
} & SnapshotProvenance &
  Pick<SnapshotCaptureAnnotations, 'foregroundOwnerApp'>;

export type SnapshotRuntimeAcquiredResult = Readonly<{
  stage: 'acquired';
  acquisition: IosSnapshotAcquisitionFacts & Readonly<{ producer: IosAcquisitionProducer }>;
}>;

export type SnapshotRuntimeResult = SnapshotResult | SnapshotRuntimeAcquiredResult;

/** The application an owner's launch reports it started, when the launch names one. */
export type ApplicationLaunchReport = Readonly<{
  launchedAppBundleId?: string;
  /** iOS simulator: the process that the launch started. */
  launchedPid?: number;
  /** Android: the app's launcher activities other than the one just opened, when it has any. */
  otherLauncherActivities?: readonly string[];
  /** Android: the app crashed before its first screen and the system shows its crash dialog. */
  endedBy?: 'crash-dialog';
}>;

/** A point that carries its element's handle when the handle would press the same place. */
export type AimedPoint = Point & Readonly<{ ref?: string }>;

export type InteractorAppActions = {
  tap(x: number, y: number, ref?: string): Promise<Record<string, unknown> | void>;
  /** Complete point-press semantics for owners with fused series, alternate buttons, or surfaces. */
  pressPoint?(point: Point, options: PressPointOptions): Promise<Record<string, unknown> | void>;
  longPress(x: number, y: number, durationMs?: number): Promise<Record<string, unknown> | void>;
  focus(x: number, y: number): Promise<Record<string, unknown> | void>;
  type(text: string, delayMs?: number): Promise<TypeTextBackendResult | void>;
  /**
   * Replace the target's text with `text`. The empty string is the clear request (#2063), not a
   * no-op: an implementation must empty the field or fail — never report success over an
   * untouched value. A backend with no clear mechanism refuses the empty text up front (see the
   * webdriver interactor).
   */
  fill(
    x: number,
    y: number,
    text: string,
    delayMs?: number,
    options?: { allowNonHittableCoordinateFallback?: boolean; target?: ElementTextTarget },
  ): Promise<Record<string, unknown> | void>;
  scroll(
    direction: ScrollDirection,
    options?: ScrollExecutionOptions,
  ): Promise<Record<string, unknown> | void>;
  back(mode?: BackMode): Promise<void>;
  setOrientation(orientation: DeviceRotation): Promise<{ orientation?: DeviceRotation } | void>;
};

export type Interactor = InteractorAppActions & {
  open(
    app: string,
    options?: {
      activity?: string;
      appBundleId?: string;
      launchConsole?: string;
      launchArgs?: string[];
      metroRoutePort?: number;
      terminateRunningApp?: boolean;
      url?: string;
    },
  ): Promise<ApplicationLaunchReport | void>;
  openDevice(): Promise<void>;
  close(app: string): Promise<void>;
  /** Alternate mouse buttons for owners that otherwise use the shared point-press series. */
  alternateClick?(
    point: Point,
    button: 'secondary' | 'middle',
  ): Promise<Record<string, unknown> | void>;
  /** Owner-native ref routes; currently the managed web runtime is their only local owner. */
  tapRef?(ref: string): Promise<Record<string, unknown> | void>;
  focusRef?(ref: string): Promise<void>;
  tapElementSelector?(selector: ElementSelectorTapOptions): Promise<Record<string, unknown> | void>;
  /**
   * Fused double-click for owners that have one. The shared `--count` series cannot stand in for it —
   * it spaces and jitters independent presses rather than firing one pair the target reads as a
   * double — so an owner with no such mechanic leaves this undefined and `press --double` reports the
   * gap instead of resolving a denial.
   */
  doubleTap?(x: number, y: number): Promise<Record<string, unknown> | void>;
  /**
   * How the app the runner context names is running, as the platform reports it. The Apple runner
   * reads `XCUIApplication.state`; owners that read the foreground elsewhere leave it undefined.
   */
  appState?(): Promise<AppStateRuntimeResult>;
  /**
   * Move the pointer to a point without pressing. Only pointer-driven
   * platforms (web today) implement it; touch platforms have no hover state
   * and leave it undefined, which the `hover` command reports as unsupported.
   */
  hover?(x: number, y: number, ref?: string): Promise<Record<string, unknown> | void>;
  hoverRef?(ref: string): Promise<Record<string, unknown> | void>;
  fillRef?(ref: string, text: string, delayMs?: number): Promise<Record<string, unknown> | void>;
  screenshot(outPath: string, options?: ScreenshotOptions): Promise<ScreenshotCaptureFacts | void>;
  setViewport?(width: number, height: number): Promise<Record<string, unknown> | void>;
  snapshot(options?: SnapshotOptions): Promise<SnapshotRuntimeResult>;
  /**
   * Native reading of the live text at a point, when the backend has one. Answers the text the
   * owner can see right now, which can exceed what an already-captured node carries (an editable
   * field whose value is longer than its label). Optional: a backend without it leaves the
   * captured tree as the complete answer.
   */
  readTextAtPoint?(
    point: Point,
    options?: {
      appBundleId?: string;
      surface?: SessionSurface;
      signal?: AbortSignal;
      target?: ElementTextTarget;
    },
  ): Promise<string | undefined>;
  /**
   * Native text-presence reading, when the backend has one that does not require a tree capture.
   * A `true` answer is authoritative; anything else means "not proven here" and the caller
   * consults the canonical tree (see `FindTextResult`).
   */
  findText?(
    text: string,
    options?: { appBundleId?: string; signal?: AbortSignal },
  ): Promise<{
    found: boolean;
  }>;
  gestureViewport?(scope?: GestureViewportScope): Promise<Rect>;
  /**
   * Physical pixels per density-independent pixel of the display the gesture frame is measured
   * on, read from the device now; `undefined` when the owner could not read one. The owner bounds
   * the read and stops it when `signal` aborts.
   */
  readDisplayDensity?(options?: { signal?: AbortSignal }): Promise<number | undefined>;
  back(mode?: BackMode): Promise<void>;
  /**
   * Optional (parity with `actionButton`): opens the springboard, a control not every owner
   * carries. An owner without it leaves it undefined; its fact refuses the press before binding,
   * and the system-button binder fails closed rather than resolving an absent member as a
   * successful no-op.
   */
  home?(): Promise<void>;
  /** Hands rotation back to the sensor; only an owner whose `setOrientation` locks it carries this. */
  unlockOrientation?(): Promise<void>;
  performGesture?(plan: GesturePlan): Promise<Record<string, unknown> | void>;
  /**
   * Optional (parity with `home`): opens the recents surface, a control not every owner carries.
   * An owner without it leaves it undefined; its fact refuses the press before binding, and the
   * system-button binder fails closed rather than resolving an absent member as a successful
   * no-op.
   */
  appSwitcher?(): Promise<void>;
  /**
   * Optional (parity with `home`): presses one TV remote key, a control only TV-capable owners
   * carry. An owner without it leaves it undefined; its fact refuses the press before binding,
   * and the TV remote binder fails closed rather than resolving an absent member as a silent
   * no-op.
   */
  tvRemote?(button: TvRemoteButton, durationMs?: number): Promise<void>;
  /**
   * Optional (parity with `keyboardDismiss`): presses the iPhone/iPad Action Button, hardware only
   * the Apple owner carries. An owner without the button leaves it undefined; its fact refuses the
   * press before binding, and the system-button binder fails closed rather than resolving an
   * absent member as a successful no-op.
   */
  actionButton?(): Promise<void>;
  /**
   * Optional (parity with `actionButton`): sends one shake motion event to the device, which only
   * an owner with a host control for it carries. An owner without it leaves it undefined; its fact
   * refuses the shake before binding, and the system-button binder fails closed rather than
   * resolving an absent member as a successful no-op.
   */
  shake?(): Promise<void>;
  /**
   * Optional (parity with `shake`): shows the lock screen and returns once the device reports it
   * locked; a device already locked returns without a dispatch. An owner without a lock control
   * leaves it undefined, and its fact refuses `lock-screen lock` before binding.
   */
  lockScreen?(): Promise<void>;
  /**
   * Optional (parity with `lockScreen`): dismisses the lock screen back to whatever was in front
   * and returns once the device reports it unlocked. It never enters a credential: a lock that
   * asks for a PIN, pattern, password, or passcode is refused with `lock-screen-secure`.
   */
  unlockScreen?(): Promise<void>;
  /**
   * Optional (parity with `lockScreen`): reads whether the device shows its lock screen, through
   * the same state the owner's `lockScreen` and `unlockScreen` verify against, and changes nothing.
   * A state the owner cannot read throws; it is never guessed as unlocked.
   */
  lockScreenStatus?(): Promise<LockScreenState>;
  /**
   * Optional (parity with `home`): presses the physical volume-up key once, a control phone
   * owners with a volume button carry. An owner without it leaves it undefined; its fact refuses
   * the press before binding, and the system-button binder fails closed rather than resolving an
   * absent member as a silent no-op.
   */
  volumeUp?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): presses the physical volume-down key once.
   */
  volumeDown?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): presses the physical power key once, which toggles the
   * screen on Android. Apple exposes no public power/lock button press, so no Apple leaf carries
   * it; an owner without it leaves it undefined and its fact refuses before binding.
   */
  power?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): presses the media mute key once. Android-only today:
   * Apple exposes no public mute press, so no Apple leaf carries it.
   */
  mute?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): sends the explicit Android sleep event (KEYCODE_SLEEP),
   * which turns the screen off without toggling the way `power` does.
   */
  sleep?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): sends the explicit Android wake event (KEYCODE_WAKEUP),
   * which turns the screen on without toggling the way `power` does.
   */
  wake?(): Promise<void>;
  /**
   * Optional (parity with `volumeUp`): presses the media play/pause key once. The press goes to
   * whatever media session the OS routes it to; it does not claim playback started.
   */
  mediaPlayPause?(): Promise<void>;
  /** Optional (parity with `mediaPlayPause`): presses the media next key once. */
  mediaNext?(): Promise<void>;
  /** Optional (parity with `mediaPlayPause`): presses the media previous key once. */
  mediaPrevious?(): Promise<void>;
  /** Optional (parity with `mediaPlayPause`): presses the media rewind key once. */
  mediaRewind?(): Promise<void>;
  /** Optional (parity with `mediaPlayPause`): presses the media fast-forward key once. */
  mediaFastForward?(): Promise<void>;
  /** Optional: owners with no live keyboard status read leave it undefined. Each owner answers with
   *  its own {@link KeyboardStatusResult} kind. */
  keyboardStatus?(): Promise<KeyboardStatusResult>;
  voiceOver?(): Promise<VoiceOverResult>;
  /** Optional: platforms with no keyboard-dismiss concept leave it undefined. */
  keyboardDismiss?(): Promise<KeyboardDismissResult>;
  /** Optional: platforms with no keyboard-return concept leave it undefined. */
  keyboardEnter?(): Promise<KeyboardEnterResult>;
  keyboardPress?(press: KeyboardPress): Promise<void>;
  /**
   * Optional (parity with `readSetting`): the owner's pasteboard read. An owner with no clipboard
   * surface leaves both halves undefined; its fact refuses the half before binding, and the
   * clipboard binder fails closed rather than resolving an absent member as an empty answer.
   */
  readClipboard?(): Promise<string>;
  /**
   * Optional (parity with `readClipboard`): the owner's pasteboard write, with the same
   * fact-then-guard contract as the read.
   */
  writeClipboard?(text: string): Promise<void>;
  setSetting(
    setting: string,
    state: string,
    appId?: string,
    options?: SettingOptions,
  ): Promise<Record<string, unknown> | void>;
  /**
   * Optional: reads back the value a device holds for one readable setting. The name is narrowed to
   * `READABLE_SETTINGS`, which is not every setting the write switch serves, and an owner's dispatch
   * is exhaustive over it — a setting joins the list only with an owner that answers it. An owner with
   * no read path leaves the member undefined; its fact refuses the read before binding, so an absent
   * method can never resolve into an empty answer.
   */
  readSetting?(setting: ReadableSetting): Promise<ReadSettingResult>;
  /**
   * The four alert legs. Each owner runs its own observation and, where it needs one, its own
   * poll: an alert is a transient device surface, and how long to look for it — and how to press
   * its buttons — is family mechanics, not something a caller can supply. `timeoutMs` is the
   * whole window the caller allows; the owner spends it however its backend requires.
   *
   * Optional: an owner with no alert surface leaves all four undefined. Its facts refuse every leg
   * before binding, so the absent members are never resolved, and a fact that admitted a leg the
   * interactor cannot serve fails closed instead of answering empty.
   */
  readAlert?(options?: AlertInteractorOptions): Promise<Record<string, unknown>>;
  awaitAlert?(options?: AlertInteractorOptions): Promise<Record<string, unknown>>;
  acceptAlert?(options?: AcceptAlertInteractorOptions): Promise<Record<string, unknown>>;
  dismissAlert?(options?: AlertInteractorOptions): Promise<Record<string, unknown>>;
};

/**
 * The session-derived target one alert leg acts on. `appBundleId` is separate from the runner
 * context's because the macOS helper reads a frontmost-app surface with no bundle at all, and
 * the two must not collapse into one field that means both.
 */
export type AlertInteractorOptions = {
  timeoutMs?: number;
  /** The daemon request's cancellation; owners whose transport can abort thread it into the legs. */
  signal?: AbortSignal;
  appBundleId?: string;
  surface?: SessionSurface;
  /** `accept` and `dismiss` only: the exact label of the button to activate instead of a ranked one. */
  label?: string;
};

export type AcceptAlertInteractorOptions = AlertInteractorOptions & {
  /** The backend taps nothing unless the alert is the marked launch confirmation. */
  launchConfirmationOnly?: boolean;
};
