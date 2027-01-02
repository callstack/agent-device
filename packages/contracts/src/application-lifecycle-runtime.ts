import type { RuntimeOperationName } from './runtime-operation-names.ts';
import type { RuntimeOperationFact } from './platform-runtime.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { ApplicationLaunchReport, Interactor, RunnerContext } from './interactor-types.ts';
import type { RunnerLogicalLeaseContext } from './runner-lease-context.ts';
import type { SessionSurface } from './session-surface.ts';
import type { ProviderPortReverseOptions } from './provider-device-runtime.ts';
import type { TargetShutdownResult } from './target-shutdown-contract.ts';
import type { DeviceBootPerformance } from './device-boot.ts';
import type { ReasonTable } from '@agent-device/kernel/errors';

/** Why `open` could not write a React Native app's dev-server preferences. */
export const RUNTIME_HINT_WRITE_REASONS = {
  // `adb shell run-as` cannot drop privileges on this Android device, so no app's dev-server
  // preferences can be written. A forward on the default Metro port 8081 still opens and reports
  // `data.metroPreferencesNotWritten`; any other port refuses with `UNSUPPORTED_OPERATION`.
  androidRunAsUnavailable: { reason: 'android_run_as_unavailable', commands: ['open'] },
} as const satisfies ReasonTable<'open'>;
export type RuntimeHintWriteReason =
  (typeof RUNTIME_HINT_WRITE_REASONS)[keyof typeof RUNTIME_HINT_WRITE_REASONS]['reason'];

/**
 * A deliberately neutral runtime-hint payload. Daemon policy owns parsing and
 * persistence; a platform implementation owns how its native runtime consumes
 * these key/value entries.
 */
export type RuntimeHintValues = Readonly<Record<string, string>>;

/**
 * The hint keys that name a JavaScript bundle transport, as opposed to a one-shot navigation
 * (`launchUrl`). Only these require a native write on open and a native removal on close, so the
 * set lives here once rather than being re-listed by each caller that gates on it.
 */
const RUNTIME_TRANSPORT_HINT_KEYS = ['metroHost', 'metroPort', 'bundleUrl'] as const;

/** True when applying these hints has a native effect a platform must later undo. */
export function hasRuntimeTransportHintValues(
  values: Partial<Record<(typeof RUNTIME_TRANSPORT_HINT_KEYS)[number], string | number>>,
): boolean {
  return RUNTIME_TRANSPORT_HINT_KEYS.some((key) => values[key] !== undefined);
}

/** Request-scoped runner/diagnostic context, without daemon request types. */
export type ApplicationLifecycleExecution = Readonly<{
  /**
   * Absolute time by which a cold device's boot must finish. The `open` handler computes it once
   * from `open --timeout` and passes the same value to a cold AVD boot and to open preparation.
   * Absent means the platform's default boot wait; `prepare` derives its own deadline from
   * `timeoutMs`.
   */
  startupDeadlineAtMs?: number;
  /**
   * Absolute time by which the request must have its result: its enforced daemon deadline, or its
   * admission plus what its client envelope leaves the daemon. Absent for a request no transport
   * admitted.
   */
  requestDeadlineAtMs?: number;
  requestId?: string;
  logPath?: string;
  traceLogPath?: string;
  verbose?: boolean;
  activity?: string;
  launchConsole?: string;
  launchArgs?: readonly string[];
  clearAppState?: boolean;
  metroRoutePort?: number;
  iosXctestrunFile?: string;
  iosXctestDerivedDataPath?: string;
  iosXctestEnvDir?: string;
  runnerLeaseContext?: RunnerLogicalLeaseContext;
  /**
   * The runtime operations the steps still ahead of this request inside the same plan (today: the
   * remaining steps of a `batch`) must execute, derived by the daemon from the command descriptors'
   * declared runtime uses. Never a public flag and never on the wire. Absent when the future of the
   * session is unknown (a standalone command).
   */
  plannedOperations?: readonly RuntimeOperationName[];
}>;

/** Semantic target resolution used before an application open. */
export type OpenTargetResolutionInput = Readonly<{
  target?: string;
  currentAppBundleId?: string;
  surface: SessionSurface;
}>;

export type OpenTargetResolution = Readonly<{
  appBundleId?: string;
  appName?: string;
  /** Any bundle id retained for this URL belongs to the session, not a resolved handler. */
  urlHandlerUnknown?: true;
}>;

/** Start a route on the bound device and return its session-owned cleanup. */
export type StartMetroForward = (port: number) => Promise<() => Promise<void>>;

/** Native work that must occur before the visible open dispatch. */
export type OpenApplicationPreparationInput = Readonly<{
  target?: string;
  currentAppBundleId?: string;
  hasExistingSession: boolean;
  surface: SessionSurface;
  prewarmRunnerOnColdBoot: boolean;
  execution: ApplicationLifecycleExecution;
  /**
   * #4791: an owner whose preparation contains the step that could boot the device reports what that
   * step did with its own call: `performed: true` is positive proof this open booted the device, and
   * a `performed: false` answer is positive proof it did not, whatever an earlier inventory snapshot
   * said. An owner that performs no boot step in its preparation answers nothing — answering for a
   * boot made elsewhere would misreport this call.
   */
  onBootPerformance?: (performance: DeviceBootPerformance) => void;
}>;

/**
 * How much the platform's interaction host (the XCTest runner on iOS) is known to be needed by
 * the plan that contains an open. `none`: every following step is proven observation-only, so this
 * open starts no runner and releases a speculative one (started by an earlier prewarm, used by no
 * command); a runner that has served a command is the session's and stays under the idle-stop
 * policy. `possible`: the plan is unknown, so a speculative prewarm may run but observation never
 * awaits it. `required`: a following step needs the runner, so readiness is prepared now and
 * awaited by that step.
 */
export type OpenApplicationRunnerDemand = 'none' | 'possible' | 'required';

/**
 * A runtime-hints request paired with the fact-admitted operation that applies it natively. The
 * pair is one field, so a hints request cannot exist without its transport; `openApplication`
 * never imports or falls back to a sibling implementation behind a false runtime-hints fact.
 */
export type OpenApplicationRuntimeHints = Readonly<{
  values: RuntimeHintValues;
  apply: (input: RuntimeHintsApplicationInput) => Promise<void>;
}>;

/** The normalized public application launch, independent of daemon request shape. */
export type OpenApplicationInput = Readonly<{
  target?: string;
  positionals: readonly string[];
  outPath?: string;
  runtimeLaunchUrl?: string;
  appBundleId?: string;
  urlHandlerUnknown?: true;
  /**
   * The app the session was bound to before this open, never resolved from this open's target. A
   * bare deep link may be confirmed for this app only; an app resolved from the URL proves no intent.
   */
  boundAppBundleId?: string;
  surface: SessionSurface;
  hasExistingSession: boolean;
  relaunch: boolean;
  prewarmRunnerBeforeOpen: boolean;
  enableTestIme: boolean;
  /**
   * The same request captures the opened app for its session next, so an observation leaves the
   * capture host it started running for that capture. Without it, nothing would own that host.
   */
  captureFollows?: boolean;
  stateDir: string;
  /**
   * The transport hints this open must apply natively, paired with their fact-admitted apply
   * operation. Absent when the open requests no transport hint.
   */
  runtimeHints?: OpenApplicationRuntimeHints;
  execution: ApplicationLifecycleExecution;
}>;

export type OpenApplicationTiming = Readonly<{
  relaunchCloseDurationMs?: number;
  runtimeHintsDurationMs?: number;
  /** The runner demand the platform resolved for this open, when the platform decides one. */
  runnerDemand?: OpenApplicationRunnerDemand;
  runnerPrewarmKind?: 'session' | 'xctestrun';
  runnerPrewarmScheduled?: boolean;
  runnerPrewarmWaited?: boolean;
  runnerPrewarmDurationMs?: number;
  openDispatchDurationMs?: number;
  launchUrlDurationMs?: number;
  postOpenSettleDurationMs?: number;
  /** Unset when the open had no launched app to observe, such as a URL or deep-link target. */
  postOpenObservation?: PostOpenObservation;
  /** Why the observation could not run; present exactly when it is `probe-failed`. */
  postOpenObservationFailure?: PostOpenObservationFailure;
  /**
   * Present when the owner verified after its dispatch which app holds the foreground, and the
   * launched app never did.
   */
  foregroundVerification?: OpenForegroundVerification;
}>;

/**
 * What an owner learned when it verified after its dispatch which app holds the foreground, and
 * the launched app never held it. A launch dispatch can report success while a system surface (a
 * lock screen is the typical one) keeps the launched app behind it, so the verification is a
 * bounded poll of the platform's own foreground read. It is present only when unconfirmed, and
 * its state names what the probe actually saw:
 *
 * - `other-foreground`: a read succeeded and named another app in the foreground.
 * - `no-foreground`: a read succeeded and no mission is foreground. A lock screen is the typical
 *   cause; unlock the device and retry.
 * - `probe-failed`: no read in the budget produced a parsed mission list. Check the device
 *   connection; this claims nothing about the launched app.
 */
export type OpenForegroundVerification =
  | Readonly<{ state: 'other-foreground'; foregroundPackage: string }>
  | Readonly<{ state: 'no-foreground' }>
  | Readonly<{ state: 'probe-failed' }>;

/**
 * What an app open learned about the launched app before it returned. A local iOS Simulator asks
 * its host AX bridge; a local Android device captures the app through the snapshot helper. Each
 * owner bounds the observation, and the open succeeds whatever the value is.
 *
 * - `observable`: the launched app's tree was readable.
 * - `unobservable`: the app stayed unreadable within the owner's bounded window: a launch transition
 *   or AX-server state that did not clear, a system surface over the app, a content verdict after
 *   the capture's own re-captures, or the window ran out.
 * - `probe-failed`: the observation could not run (Android: the helper is not installed at the
 *   current version, or adb or the accessibility service failed; iOS Simulator: the app's bridge
 *   target could not be resolved, the bridge circuit is open, or the bridge failed with a code that
 *   is not a launch transition). `postOpenObservationFailure` carries the typed failure.
 * - `app-unidentified`: the open targeted an app, but the owner could not read which package it
 *   launched, so nothing was observed.
 * - `not-eligible`: the device has no observation path.
 */
export type PostOpenObservation =
  | 'observable'
  | 'unobservable'
  | 'probe-failed'
  | 'app-unidentified'
  | 'not-eligible';

/**
 * The typed failure of a `probe-failed` observation, by what stopped it.
 * - `capture`: an Android capture failed with this error `code` and typed `reason`.
 * - `target`: an iOS Simulator could not resolve the app's bridge target; the error `code` and
 *   typed `reason`.
 * - `bridge`: the iOS Simulator host AX bridge failed with this failure `kind` and `code`.
 * - `circuit`: the bridge circuit is open for this app generation. The probe did not run, or the one
 *   bounded read that a custom-scheme URL open still makes was refused.
 */
export type PostOpenObservationFailure =
  | Readonly<{ source: 'capture'; code: string; reason?: string }>
  | Readonly<{ source: 'target'; code: string; reason?: string }>
  | Readonly<{ source: 'bridge'; kind: string; code: string }>
  | Readonly<{ source: 'circuit' }>;

/**
 * An alert seen in place of the launch, and what the open reported about it. `accepted`: iOS held
 * a launch URL behind `Open in "<App>"?` naming the session app, and the open accepted it.
 * `unanswered`: the open saw an alert it did not answer, and the required reason names which leg
 * outran it; the prompt stays on screen for `alert accept --label` with its open button.
 */
export type LaunchConfirmation = 'accepted' | 'unanswered';

/** Which leg left a seen launch confirmation unanswered. Keyed, never inferred from text. */
export type LaunchConfirmationUnansweredReason = 'alert-unrecognized' | 'url-owner-unresolved';

/**
 * A launch-confirmation probe step that failed or whose result could not be verified, so whether a
 * prompt is up is unknown. Not an outcome of the confirmation itself: the open reports no
 * confirmation for it and carries this step on the response beside a warning, keeping probe
 * failure separate from what a completed probe saw.
 */
export type LaunchConfirmationProbeFailure =
  | 'alert-read'
  | 'alert-accept'
  | 'runner'
  | 'unsupported';

/** What the open reports about a launch confirmation it saw, with its typed outcome paired. */
export type LaunchConfirmationOutcome =
  | Readonly<{ launchConfirmation: 'accepted'; launchConfirmationProbeFailure?: undefined }>
  | Readonly<{
      launchConfirmation: 'unanswered';
      launchConfirmationReason: LaunchConfirmationUnansweredReason;
      launchConfirmationProbeFailure?: undefined;
    }>;

/**
 * What a client reports about a launch confirmation. The platform always pairs an `unanswered`
 * outcome with its reason; a version-skewed daemon may not, so this adds the arm where only the
 * outcome survives and the unknown reason is omitted.
 */
export type LaunchConfirmationClientOutcome =
  | LaunchConfirmationOutcome
  | Readonly<{
      launchConfirmation: 'unanswered';
      launchConfirmationReason?: undefined;
      launchConfirmationProbeFailure?: undefined;
    }>;

/** No confirmation reported: either none was seen or the probe could not read one. */
export type LaunchConfirmationAbsent = Readonly<{
  launchConfirmation?: undefined;
  launchConfirmationProbeFailure?: LaunchConfirmationProbeFailure;
}>;

type OpenApplicationOutcomeBase = Readonly<{
  /** The app the open reached. The daemon reads it only when the input carried no `appBundleId`. */
  appBundleId?: string;
  /** `performance.now()` at the launch, from an owner whose `appState` can tell how it ended. */
  launchedAtMs?: number;
  /** The launched process, from an owner whose `appState` can tell why it ended. */
  launchedPid?: number;
  /** The launch itself proved that the app ended, so no state read has to confirm it. */
  endedBy?: ApplicationLaunchReport['endedBy'];
  /** As the launch reports it: `open --activity` opens one of these. */
  otherLauncherActivities?: ApplicationLaunchReport['otherLauncherActivities'];
  /** The owner dispatched a URL without identifying its handler. */
  urlHandlerUnknown?: true;
  /** Launching the app before sending a URL can restart a running instance. */
  mayRestartRunningApp?: true;
  /**
   * The app target already held the foreground when the open dispatched, so the platform's launch
   * is a re-activation of the running app, not a restart. The open keeps its idempotent semantics;
   * `open --relaunch` stays the caller's restart path. Present only when an owner read the
   * foreground before its dispatch; an unreadable read claims nothing.
   */
  alreadyForeground?: true;
  /** Publishes what the owner withholds until the daemon has published the session of this open. */
  commit?: () => void;
  timing: OpenApplicationTiming;
}>;

export type OpenApplicationOutcome = OpenApplicationOutcomeBase &
  (LaunchConfirmationOutcome | LaunchConfirmationAbsent);

/** Applies or clears a platform's native representation of neutral runtime hints. */
export type RuntimeHintsApplicationInput = Readonly<{
  appId?: string;
  values: RuntimeHintValues;
  /** Only session teardown may skip a clear while a provider has no device connection. */
  endingSession?: true;
}>;

/** Native close dispatch; target omission means the platform's session-level close semantics. */
export type CloseApplicationInput = Readonly<{
  positionals: readonly string[];
  outPath?: string;
  appBundleId?: string;
  surface: SessionSurface;
  /** A selector-only close establishes readiness inside its admitted lifecycle binding. */
  ensureReady?: boolean;
  /** Only session teardown may skip the native app stop after a provider disconnects. */
  endingSession?: true;
  /**
   * `kill` asks for system-initiated process death of the positional target (Maestro `killApp`);
   * absent means an ordinary close. A backend without such a primitive closes normally.
   */
  mode?: 'kill';
  execution: ApplicationLifecycleExecution;
}>;

/** Post-resource close work owned by the selected platform runtime. */
export type CloseApplicationFinalizationInput = Readonly<{
  appBundleId?: string;
  surface: SessionSurface;
  retainRunner: boolean;
  stateDir: string;
  /**
   * The running app must keep running: a parent session still names it, or the platform refused a
   * close that named an app. A failed close without an app does not set it.
   */
  keepsApp?: boolean;
  /** Daemon shutdown defers runner termination to the gateway's single final phase. */
  daemonShutdown?: boolean;
  /** `close --shutdown` is an admitted close finalization effect, never a daemon fallback. */
  shutdownTarget?: boolean;
}>;

export type CloseApplicationFinalizationResult = Readonly<{
  shutdown?: TargetShutdownResult;
}>;

export type PrepareAppleRunnerInput = Readonly<{
  timeoutMs: number;
  execution: ApplicationLifecycleExecution;
}>;

export type PrepareAppleRunnerResult = Readonly<{
  runner: Record<string, unknown>;
  cache?: string;
  artifact?: string;
  buildMs?: number;
  connectMs: number;
  healthCheckMs: number;
  xctestrunPath?: string;
  recoveryReason?: string;
  failureReason?: string;
}>;

/** Controls whether an opportunistic runner session prewarm also proves readiness. */
export type AppleRunnerSessionPrewarmOptions = Readonly<{
  healthCheck?: boolean;
}>;

/**
 * The `openApplication` fact subject that answers whether a launch can carry process arguments
 * (`open --launch-args`). An owner that declares no subject answers from its base fact; an owner
 * that lists this subject refuses exactly the launches that carry arguments, so a reader can meet
 * the refusal before it dispatches the launch's first mutation (#5733).
 */
export const OPEN_LAUNCH_ARGUMENTS_SUBJECT = 'launch-args';

/** Individual semantic operations exposed by the application lifecycle runtime facet. */
export type ApplicationLifecycleRuntimeOperations = Readonly<{
  resolveOpenTarget(input: OpenTargetResolutionInput): Promise<OpenTargetResolution>;
  prepareApplicationOpen(
    input: OpenApplicationPreparationInput,
  ): Promise<{ startMetroForward: StartMetroForward } | void>;
  openApplication(input: OpenApplicationInput): Promise<OpenApplicationOutcome>;
  applyRuntimeHints(input: RuntimeHintsApplicationInput): Promise<void>;
  clearRuntimeHints(input: RuntimeHintsApplicationInput): Promise<void>;
  closeApplication(input: CloseApplicationInput): Promise<void>;
  finalizeApplicationClose(
    input: CloseApplicationFinalizationInput,
  ): Promise<CloseApplicationFinalizationResult | void>;
  prepareAppleRunner(input: PrepareAppleRunnerInput): Promise<PrepareAppleRunnerResult>;
  /** Exact provider-owned port reverse; local owners publish an unavailable fact. */
  configureProviderPortReverse(
    input: ProviderPortReverseOptions,
  ): Promise<Record<string, unknown> | undefined>;
}>;

/**
 * Exact provider dispatch captured when a lifecycle binding is admitted. It deliberately does
 * not consult request-scoped provider state: a later operation either uses this owner-selected
 * interactor or fails closed before any local platform implementation can be reached.
 */
export type ApplicationLifecycleProviderInteractorResolver = (
  runner: RunnerContext,
) => Interactor | undefined;

/**
 * The full lifecycle-operation denominator, expressed once so every local and provider runtime
 * must deliberately classify every command-facing operation. Facts describe canonical operations,
 * never a shared lifecycle family: an owner may implement several operations together, but it
 * cannot make one operation available by borrowing another operation's fact.
 */
export type ApplicationLifecycleOperationFacts = Readonly<{
  [Key in keyof ApplicationLifecycleRuntimeOperations]: RuntimeOperationFact;
}>;

const applicationLifecycleOperationKeys = [
  'resolveOpenTarget',
  'prepareApplicationOpen',
  'openApplication',
  'applyRuntimeHints',
  'clearRuntimeHints',
  'closeApplication',
  'finalizeApplicationClose',
  'prepareAppleRunner',
  'configureProviderPortReverse',
] as const satisfies readonly (keyof ApplicationLifecycleRuntimeOperations)[];

export function applicationLifecycleOperationFacts(
  facts: ApplicationLifecycleOperationFacts,
): ApplicationLifecycleOperationFacts {
  return Object.freeze({
    resolveOpenTarget: facts.resolveOpenTarget,
    prepareApplicationOpen: facts.prepareApplicationOpen,
    openApplication: facts.openApplication,
    applyRuntimeHints: facts.applyRuntimeHints,
    clearRuntimeHints: facts.clearRuntimeHints,
    closeApplication: facts.closeApplication,
    finalizeApplicationClose: facts.finalizeApplicationClose,
    prepareAppleRunner: facts.prepareAppleRunner,
    configureProviderPortReverse: facts.configureProviderPortReverse,
  });
}

/**
 * A runtime owner may share one lifecycle implementation across cells, but its binding exposes
 * only operations admitted by that exact cell's facts. This prevents an unavailable leaf from
 * carrying a callable sibling operation behind a stale or bypassed handler projection.
 */
export function availableApplicationLifecycleOperations(
  operations: ApplicationLifecycleRuntimeOperations,
  facts: ApplicationLifecycleOperationFacts,
): Partial<ApplicationLifecycleRuntimeOperations> {
  return Object.freeze(
    Object.fromEntries(
      applicationLifecycleOperationKeys.flatMap((key) =>
        facts[key].available ? [[key, operations[key]]] : [],
      ),
    ),
  ) as Partial<ApplicationLifecycleRuntimeOperations>;
}

/** Local interactor construction stays a narrow host tool, never a lifecycle dispatcher. */
export type LocalApplicationInteractorHost = Readonly<{
  resolve(device: DeviceInfo, runner: RunnerContext): Promise<Interactor>;
}>;

/** Lazy Apple mechanics used by the Apple package's own lifecycle binding. */
export type AppleApplicationTools = Readonly<{
  resolveOpenTarget(
    device: DeviceInfo,
    input: OpenTargetResolutionInput,
  ): Promise<OpenTargetResolution>;
  prewarmRunnerCache(
    device: DeviceInfo,
    execution: ApplicationLifecycleExecution,
    signal: AbortSignal,
  ): Promise<void>;
  prewarmRunnerSession(
    device: DeviceInfo,
    execution: ApplicationLifecycleExecution,
    signal: AbortSignal,
    propagateError: boolean,
    options?: AppleRunnerSessionPrewarmOptions,
  ): Promise<void>;
  notifyRunnerAppRelaunched(
    device: DeviceInfo,
    execution: ApplicationLifecycleExecution,
    signal: AbortSignal,
  ): Promise<void>;
  stopRunnerSession(deviceId: string): Promise<void>;
  /**
   * Whether asking this device's runner now would be answered without a startup wait. A starting
   * session is not live; a runner with no startup cost is. Observation paths use it to avoid
   * awaiting runner readiness they do not need.
   */
  hasLiveRunnerSession(
    device: DeviceInfo,
    execution: Readonly<{ requestId?: string }>,
  ): Promise<boolean>;
  /** Stops a runner a prewarm started that no command has used; true when one was stopped. */
  releaseSpeculativeRunner(
    device: DeviceInfo,
    execution: Readonly<{ requestId?: string }>,
  ): Promise<boolean>;
  /**
   * Releases this device's runner at session close. When `retain` is set and the runner is idle it
   * keeps warm reuse under an idle-stop timer; otherwise it stops now. A runner whose last exchange
   * reported main-thread work still draining is never retained, so a stalled process is not pooled
   * back out to the next `open` (#2552). Awaited so `close` returns only once the lease is gone.
   */
  releaseRunnerOnClose(deviceId: string, options: Readonly<{ retain: boolean }>): Promise<void>;
  prepareRunner(
    device: DeviceInfo,
    input: PrepareAppleRunnerInput,
    signal: AbortSignal,
  ): Promise<PrepareAppleRunnerResult>;
  applyRuntimeHints(device: DeviceInfo, input: RuntimeHintsApplicationInput): Promise<void>;
  clearRuntimeHints(device: DeviceInfo, input: RuntimeHintsApplicationInput): Promise<void>;
  dismissCloseAlerts(device: DeviceInfo, input: CloseApplicationFinalizationInput): Promise<void>;
  /** The devices whose runner was handed to the next daemon instead of stopped. */
  detachRunnerSessionsForShutdown(): Promise<readonly string[]>;
  /** The devices whose runner this daemon stopped. */
  finalizeRunnerSessionsForShutdown(): Promise<readonly string[]>;
}>;

/** Lazy Android mechanics used by the Android package's own lifecycle binding. */
export type AndroidApplicationTools = Readonly<{
  resolveOpenTarget(
    device: DeviceInfo,
    input: OpenTargetResolutionInput,
  ): Promise<OpenTargetResolution>;
  inferOpenedAppBundleId(
    device: DeviceInfo,
    target: string | undefined,
    currentAppBundleId: string | undefined,
    launchedAppBundleId: string | undefined,
  ): Promise<string | undefined>;
  resetFramePerfStats(device: DeviceInfo, appBundleId: string): Promise<void>;
  applyRuntimeHints(device: DeviceInfo, input: RuntimeHintsApplicationInput): Promise<void>;
  clearRuntimeHints(device: DeviceInfo, input: RuntimeHintsApplicationInput): Promise<void>;
  activateTestIme(device: DeviceInfo, input: Readonly<{ stateDir: string }>): Promise<void>;
  restoreTestIme(
    device: DeviceInfo,
    input: Readonly<{ stateDir: string; shutdownTarget: boolean; signal: AbortSignal }>,
  ): Promise<void>;
  recoverTestImeStartup(input: Readonly<{ stateDir: string }>): Promise<void>;
  hasTestImeRecoveryEvidence(stateDir: string): Promise<boolean>;
}>;

/** Gateway-coordinated durable phases whose concrete mechanics stay package-owned. */
export type ApplicationLifecycleResourceLifecycle = Readonly<{
  recoverStartupResources(input: Readonly<{ stateDir: string }>): Promise<void>;
  detachForDaemonShutdown(): Promise<readonly string[]>;
  finalizeDaemonShutdown(): Promise<readonly string[]>;
}>;
