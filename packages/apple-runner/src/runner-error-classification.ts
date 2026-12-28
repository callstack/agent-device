import {
  AppError,
  isRequestCanceledDetails,
  type AppErrorCode,
  type AppErrorDetails,
  type DispatchDisclosure,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isCommandTimeoutError } from './host.ts';
import type {
  IosDeveloperDiskImageState,
  IosDeveloperModeState,
} from './runner-physical-device.ts';
import {
  COMMAND_ALREADY_FINISHED_RUNNER_CODE,
  RUNNER_WEDGED_RUNNER_CODE,
  type RunnerTableErrorCode,
  type RunnerCommand,
  RUNNER_ERROR_REASONS,
} from './runner-contract.ts';
import { isReadOnlyRunnerCommand } from './runner-command-traits.ts';

export const RUNNER_CACHE_RECOVERY_HINT =
  'If runner build products look stale or corrupted, run `pnpm clean:xcuitest` in a local checkout, or remove ~/.agent-device/apple-runner/derived, then retry.';

/**
 * Details evidence a rule requires beyond code and message. A predicate rather than a
 * fixed vocabulary because the useful evidence is a shape: a recorded deadline, a
 * preflight marker, a runner error code. Every predicate below names one.
 */
type RunnerErrorDetailsMatch = (details: AppErrorDetails) => boolean;

/**
 * Why agent-device's own runner connect path gave up, published in
 * `details.runnerConnectFailureReason` by the error that path throws. It sits beside
 * `details.reason` rather than in it: on the refused-connection and early-exit failures
 * `reason` already carries the `BootFailureReason` the caller's hint answers.
 */
export type RunnerConnectFailureReason =
  | 'xcodebuild_exited_early'
  | 'runner_connect_refused'
  | 'runner_endpoint_probe_exhausted'
  | 'runner_session_draining'
  | 'runner_session_stopped';

export function runnerConnectFailureDetails(reason: RunnerConnectFailureReason) {
  return { runnerConnectFailureReason: reason };
}

export const RUNNER_EXCHANGE_REASONS = {
  /** Not resent, and a read never carries it, because a read is resent. */
  // A mutation's reply was lost and status recovery found no result, so it may have run;
  // observe the screen before acting again.
  replyLost: { reason: 'runner_reply_lost' },
  // The HTTP forwarder in front of the runner answered 502, 503 or 504.
  forwardingUnavailable: { reason: 'runner_forwarding_unavailable' },
} as const satisfies ReasonTable<'apple runner'>;

type RunnerErrorMatch = {
  /** Required `AppError.code`; absent = any AppError. */
  code?: AppErrorCode;
  /** Every entry must appear in lowercased message (for foreign runtime text copied into message). */
  foreignMessageIncludesAll?: readonly string[];
  /** Every entry must appear in lowercased runnerToolText (message plus tool stdout/stderr). */
  toolTextIncludesAll?: readonly string[];
  /** Every entry must appear in the SAME line of lowercased runnerToolText (#2688 review). */
  toolTextLineIncludesAll?: readonly string[];
  /** Required details evidence beyond code/message. */
  details?: RunnerErrorDetailsMatch;
};

/**
 * The runner refused the command before running it while abandoned main-thread work drains (#1105).
 * The runner code owns the verdict — never `details.reason`, which a host path can publish for its
 * own refusals, and never `details.retriable`, which also marks producers that must not be resent.
 */
const hasRunnerBusyCode: RunnerErrorDetailsMatch = (details) =>
  details.runnerErrorCode === ('RUNNER_BUSY' satisfies RunnerTableErrorCode);
/**
 * The host's own `DevToolsSecurity -status` read, published as typed details by the probe that
 * takes it. The build-failure rule below keys on this field and never on the probe's message, so
 * an error that merely says developer mode is disabled cannot be read as a host refusal (#2680).
 */
const hasDevToolsSecurityStatus: RunnerErrorDetailsMatch = (details) =>
  typeof details.devToolsSecurityStatus === 'string';
/** The failed xcodebuild phase resolved its destination in a scoped simulator set. */
const hasSimulatorSetPath: RunnerErrorDetailsMatch = (details) =>
  typeof details.simulatorSetPath === 'string';
const hasUsbmuxDeviceUnattached: RunnerErrorDetailsMatch = (details) =>
  details.usbmuxDeviceAttached === false;
const hasReason =
  (r: string): RunnerErrorDetailsMatch =>
  (d) =>
    d.reason === r;
const hasConnectReason =
  (...r: RunnerConnectFailureReason[]): RunnerErrorDetailsMatch =>
  (d) =>
    r.includes(d.runnerConnectFailureReason as RunnerConnectFailureReason);
/**
 * The terminal verdict of a runner launch whose cause the launch output itself names — the simulator
 * service this macOS refused to load, or a scoped-set destination this Xcode cannot resolve. It keys on
 * the reason the launch paths publish, never on the tool sentence they quote, so foreign text carrying
 * Xcode's own wording cannot, on its own, mark a failure terminal.
 */
const hasLaunchLogCauseFailure: RunnerErrorDetailsMatch = (details) =>
  details.reason === RUNNER_STARTUP_FAILURE_REASONS.simulatorServiceHubUnavailable.reason ||
  details.reason === RUNNER_STARTUP_FAILURE_REASONS.simulatorSetDestinationNotFound.reason;
/**
 * The preflight marks whatever it was waiting on when it stopped, and one of the things it waits on
 * is a caller that stopped waiting. A canceled request is not a wedged runner: the restart this
 * marker authorises would boot a runner for a command nobody is going to send again. Every abort in
 * the connect loop normalizes to the typed canceled reason before it reaches here.
 */
const hasReadinessPreflightFailure: RunnerErrorDetailsMatch = (details) =>
  details.runnerReadinessPreflightFailed === true && !isRequestCanceledDetails(details);

type RunnerErrorVerdicts = {
  retryable?: boolean; // Transport failure or structured refusal permits same-session resend.
  drainResend?: boolean; // isRunnerBusyError: runner refused fast while work drains.
  connectRetry?: boolean; // shouldRetryRunnerConnectError: connect loop may keep waiting.
  sessionFatalReason?: string; // Invalidate cached runner session with this reason.
  restartBeforeSend?: boolean; // Restart session and replay before command was sent.
  restartAfterReadinessPreflight?: boolean; // Readiness preflight gave up before command was written.
  artifactSuspect?: boolean; // Runner never accepted connection; restored artifact is suspect.
  retainSession?: boolean; // Transport outage leaves current generation owned for next command.
  postSendRecovery?: boolean; // Status recovery can reach runner after lost response.
};

/**
 * Why the Apple runner could not reach the point of serving a command (#2680). Published in
 * `details.reason` on the `COMMAND_FAILED` every one of these paths throws, so a caller branches
 * on the reason instead of matching prose; the hint that answers it travels with it in
 * {@link RUNNER_ERROR_RULES}.
 *
 * This is the vocabulary #2683 adds the device-readiness members to (Developer Mode and developer
 * disk image state read from the device itself), which is why it is keyed on startup rather than on
 * `xcodebuild`: an iPhone that refuses the runner for reasons other than signing stops the runner
 * before a build is ever the question.
 *
 * Placement: here beside the rules that produce it, not in `@agent-device/contracts`. Every member
 * names a verdict an Apple runner path reaches, while `contracts` carries shapes several surfaces
 * answer with (`InfrastructureBootFailureReason`, which both simulator and device boot use).
 * Nothing outside this package publishes or consumes this enum, and one declaration is the only way
 * a row and its reason cannot disagree.
 */
export const RUNNER_STARTUP_FAILURE_REASONS = {
  // The runner's bundle identifier is taken; set AGENT_DEVICE_IOS_BUNDLE_ID to a unique value.
  bundleIdentifierAlreadyRegistered: { reason: 'bundle_identifier_already_registered' },
  // The runner build needs a development team for signing.
  signingNoDevelopmentTeam: { reason: 'signing_no_development_team' },
  // No installed provisioning profile covers the runner, or the one found is unusable.
  signingProvisioningProfileMissing: { reason: 'signing_provisioning_profile_missing' },
  // The runner build failed on code signing for a cause the output does not name.
  signingUnspecified: { reason: 'signing_unspecified' },
  // DevToolsSecurity is disabled on the host, so the UI test runner cannot be attached.
  devToolsSecurityDeveloperModeDisabled: { reason: 'devtools_security_developer_mode_disabled' },
  /**
   * macOS gates `DTServiceHub` behind a version-restriction entitlement, so an Xcode older than the
   * macOS it runs on cannot bless the simulator service at all: every launch fails the same way until
   * the host selects an Xcode that supports its macOS. The launch output reports that refusal as a
   * Code=1 localDeviceConnectionWithError failure; a bless warning alone can also precede a
   * successful boot.
   */
  // macOS refused to load this Xcode's simulator service; select an Xcode that supports this macOS.
  simulatorServiceHubUnavailable: { reason: 'simulator_service_hub_unavailable' },
  /** The set is named on the command, so every retry fails the same way. */
  // xcodebuild found no simulator with this id in the requested simulator set.
  simulatorSetDestinationNotFound: { reason: 'simulator_set_destination_not_found' },
  /**
   * The two device-readiness members (#2683): what the iPhone itself reports through
   * `devicectl device info details`, not what another tool's output implies about it. They are listed
   * apart because they are the members {@link classifyRunnerStartupFailure} does NOT produce — no
   * xcodebuild or host-tool text establishes them, and the code that reads the device publishes them
   * with the hint beside it. The two reach the caller at different moments, which is the whole
   * asymmetry of #2683: a disabled Developer Mode toggle refuses the run up front, while an unavailable
   * developer disk image is published onto a build that named no cause of its own, because iOS 17+
   * mounts that image on demand during build and launch. A connect-stage failure always claims a cause
   * of its own (`IOS_RUNNER_CONNECT_TIMEOUT` unless a provisioning row matches first), so there the
   * image state travels only as `details.developerDiskImage`, and
   * `device_developer_disk_image_unavailable` is published only from the startup build catch.
   */
  // Developer Mode is off on the physical device, so it refuses the runner.
  deviceDeveloperModeDisabled: { reason: 'device_developer_mode_disabled' },
  // The physical device reports no developer disk image, and the runner build named no other cause.
  deviceDeveloperDiskImageUnavailable: { reason: 'device_developer_disk_image_unavailable' },
  // The runner's listener failed to bind its assigned port because that port was already in use.
  listenerPortInUse: { reason: 'runner_listener_port_in_use' },
  /** An unclassified build is not evidence of a signing problem, so the hint names none. */
  // The runner did not start and no rule proves a cause; the hint gives the cache-recovery steps.
  buildFailedUnclassified: { reason: 'build_failed_unclassified' },
} as const satisfies ReasonTable<'apple runner'>;

export type RunnerStartupFailureReason =
  (typeof RUNNER_STARTUP_FAILURE_REASONS)[keyof typeof RUNNER_STARTUP_FAILURE_REASONS]['reason'];

export const RUNNER_DEVICE_READINESS_FAILURE_REASONS = [
  RUNNER_STARTUP_FAILURE_REASONS.deviceDeveloperModeDisabled.reason,
  RUNNER_STARTUP_FAILURE_REASONS.deviceDeveloperDiskImageUnavailable.reason,
] as const;

export type RunnerDeviceReadinessFailureReason =
  (typeof RUNNER_DEVICE_READINESS_FAILURE_REASONS)[number];

/**
 * The bless sentence stays on one line, but its underlying Code=1 refusal can be on the next
 * (#3449). Code=2 interruptions can instead let the runner start (#3963).
 */
const SIMULATOR_SERVICE_HUB_BLESS_MATCH = [
  'dtservicehubclient',
  'failed to bless service hub',
] as const;

type RunnerErrorRule = {
  /** Stable rule name for tests and diagnostics. */
  reason: string;
  match: RunnerErrorMatch;
  verdicts: RunnerErrorVerdicts;
  /**
   * Set on the rules that also classify why the runner could not start (#2680). Rules like these
   * define no recovery verdicts for a runner that never came up — there is no session to invalidate
   * and nothing was sent to resend — so the axes stay empty and the row carries only reason plus
   * hint. Several rows may name one reason (bundle-identifier registration fails in two shapes),
   * and the classifier takes the first match, which is why specific rows precede generic ones.
   */
  buildFailure?: {
    reason: RunnerStartupFailureReason;
    hint: string;
    /**
     * The cause this row names inside the sentence the caller publishes, in the words the tool itself
     * used. A row that carries it is a cause the startup paths can name from the launch output alone,
     * so this module stays the only text matcher: a failure site deciding which causes deserve their own
     * sentence would be a second classifier. Rows without it travel as a reason beside the caller's
     * sentence.
     *
     * `details` is what the caller handed the classifier, so a row naming a per-launch fact reads it from
     * there ({@link runnerLaunchLogClassificationDetails}). Returning undefined when a fact is missing
     * leaves the caller's sentence standing.
     */
    messageSuffix?: (details: AppErrorDetails) => string | undefined;
  };
};

/**
 * The advice the provisioning-profile rows share (#2688). Named once so the three rows that require a
 * different complaint cannot drift into three different fixes for one lever.
 */
const PROFILE_UNUSABLE: RunnerErrorRule['buildFailure'] = {
  reason: RUNNER_STARTUP_FAILURE_REASONS.signingProvisioningProfileMissing.reason,
  hint: 'Install/select a valid iOS provisioning profile, or set AGENT_DEVICE_IOS_PROVISIONING_PROFILE.',
};

const NO_RETRY: RunnerErrorVerdicts = {
  retryable: false,
  connectRetry: false,
  artifactSuspect: false,
};

/**
 * The one declaration of runner error classes (#1631), mirroring
 * RUNNER_COMMAND_TRAITS' role for commands: every recovery predicate
 * below derives from this table instead of keeping its own substring chain,
 * and since #2680 so does the one classification of startup failures — a row
 * carries recovery verdicts, a `buildFailure` reason and hint, or both.
 * Per axis, the FIRST matching rule that defines the axis wins — which is why
 * `usbmux_device_unattached` sits first (retrying cannot attach a cable, and its
 * typed verdict carries the recovery hint a generic connect failure would replace).
 */
export const RUNNER_ERROR_RULES: readonly RunnerErrorRule[] = [
  {
    // A mutation that may have run: no axis may resend or restart it, whatever text it carries.
    reason: RUNNER_EXCHANGE_REASONS.replyLost.reason,
    match: { code: 'COMMAND_FAILED', details: hasReason(RUNNER_EXCHANGE_REASONS.replyLost.reason) },
    verdicts: {
      retryable: false,
      drainResend: false,
      connectRetry: false,
      restartBeforeSend: false,
      restartAfterReadinessPreflight: false,
    },
  },
  {
    // The runner answered without requiring the listener token, so it predates the token and
    // listens to anyone: stop it, and never resend, restart into, or replay on it.
    reason: RUNNER_ERROR_REASONS.tokenUnsupported.reason,
    match: {
      code: 'COMMAND_FAILED',
      details: hasReason(RUNNER_ERROR_REASONS.tokenUnsupported.reason),
    },
    verdicts: {
      ...NO_RETRY,
      drainResend: false,
      sessionFatalReason: RUNNER_ERROR_REASONS.tokenUnsupported.reason,
      restartBeforeSend: false,
      restartAfterReadinessPreflight: false,
    },
  },
  {
    reason: 'usbmux_device_unattached',
    match: { code: 'DEVICE_NOT_FOUND', details: hasUsbmuxDeviceUnattached },
    verdicts: { connectRetry: false },
  },
  {
    // Nothing ran: the runner answered before dispatching the command (#1105).
    reason: 'runner_busy_refusal',
    match: { code: 'COMMAND_FAILED', details: hasRunnerBusyCode },
    verdicts: { retryable: true, connectRetry: true, drainResend: true },
  },
  {
    // Waiting on the dead launch or wiping derived data cannot clear EADDRINUSE; restarting
    // retries startup before any command was sent. Placed before `xcodebuild_exited_early` so this
    // verdict wins `restartBeforeSend`.
    reason: RUNNER_STARTUP_FAILURE_REASONS.listenerPortInUse.reason,
    match: {
      code: 'COMMAND_FAILED',
      details: hasReason(RUNNER_STARTUP_FAILURE_REASONS.listenerPortInUse.reason),
    },
    verdicts: { ...NO_RETRY, restartBeforeSend: true },
  },
  {
    // Says `artifactSuspect: false` on purpose: a boot that cannot compile is not cured by wiping
    // derived data.
    reason: 'xcodebuild_exited_early',
    match: { code: 'COMMAND_FAILED', details: hasConnectReason('xcodebuild_exited_early') },
    verdicts: NO_RETRY,
  },
  {
    // A runner session whose state transitioned to draining or stopped cannot accept commands
    // and must not be spun on or restarted into.
    reason: 'runner_session_terminal',
    match: {
      code: 'COMMAND_FAILED',
      details: hasConnectReason('runner_session_draining', 'runner_session_stopped'),
    },
    verdicts: { ...NO_RETRY, restartBeforeSend: false },
  },
  {
    // The terminal reading of every cause a launch log can name: a simulator service this macOS refuses
    // to load, or a scoped-set destination this Xcode cannot resolve. Neither is cured by a connect
    // retry, a session restart, or a rebuilt artifact, and this row has to precede the generic
    // `runner_connect_refused` row to say so on a connect-shaped failure carrying one of them. It keys
    // on the reason the launch paths publish, never on the tool sentence they quote, so foreign text
    // wearing Xcode's own wording cannot mark a failure terminal on its own.
    reason: 'runner_launch_log_cause',
    match: { code: 'COMMAND_FAILED', details: hasLaunchLogCauseFailure },
    verdicts: { ...NO_RETRY, restartBeforeSend: false, restartAfterReadinessPreflight: false },
  },
  {
    // A device still mid-attachment is not a runner we can talk to yet, and waiting on
    // it inside this request is what the caller's own retry is for.
    reason: 'device_busy_connecting',
    // Xcode/CoreDevice text: "Device is busy (Connecting to <device>)".
    match: { code: 'COMMAND_FAILED', foreignMessageIncludesAll: ['device is busy', 'connecting'] },
    verdicts: { retryable: false, connectRetry: false },
  },
  {
    reason: RUNNER_EXCHANGE_REASONS.forwardingUnavailable.reason,
    match: {
      code: 'COMMAND_FAILED',
      details: hasReason(RUNNER_EXCHANGE_REASONS.forwardingUnavailable.reason),
    },
    verdicts: {
      retryable: true,
      retainSession: true,
      postSendRecovery: false,
      connectRetry: true,
      restartBeforeSend: false,
      restartAfterReadinessPreflight: false,
      artifactSuspect: false,
    },
  },
  {
    // The marker is the whole fact: the preflight gave up before the command was written, so
    // replaying it cannot duplicate anything. It is asked for alone because the preflight fails in
    // whatever shape the connect loop ended with — a refusal, an exhausted probe, a killed
    // fallback — and a rule that also required a recorded budget would fire on only some of them.
    reason: 'runner_readiness_preflight_failed',
    match: { code: 'COMMAND_FAILED', details: hasReadinessPreflightFailure },
    verdicts: { restartAfterReadinessPreflight: true },
  },
  {
    reason: 'runner_connect_refused',
    match: { code: 'COMMAND_FAILED', details: hasConnectReason('runner_connect_refused') },
    verdicts: {
      retryable: true,
      connectRetry: true,
      restartBeforeSend: true,
      artifactSuspect: true,
    },
  },
  {
    // Every endpoint answered and none of them had a runner: with a restored artifact
    // in hand, that artifact is the common cause.
    reason: 'runner_endpoint_probe_exhausted',
    match: { code: 'COMMAND_FAILED', details: hasConnectReason('runner_endpoint_probe_exhausted') },
    verdicts: { artifactSuspect: true },
  },
  {
    reason: 'fetch_failed',
    // Node's fetch (undici) rejects a failed request with TypeError "fetch failed".
    match: { code: 'COMMAND_FAILED', foreignMessageIncludesAll: ['fetch failed'] },
    verdicts: { retryable: true, connectRetry: true },
  },
  {
    reason: 'econnrefused',
    // Node's net socket: "connect ECONNREFUSED <address>".
    match: { code: 'COMMAND_FAILED', foreignMessageIncludesAll: ['econnrefused'] },
    verdicts: { retryable: true, connectRetry: true },
  },
  {
    reason: 'socket_hang_up',
    // Node's http client: "socket hang up" when the peer closes before responding.
    match: { code: 'COMMAND_FAILED', foreignMessageIncludesAll: ['socket hang up'] },
    verdicts: { retryable: true, connectRetry: true },
  },
  {
    reason: 'ax_snapshot_failure',
    match: { code: 'IOS_AX_SNAPSHOT_FAILED' },
    verdicts: { sessionFatalReason: 'ax_snapshot_failure' },
  },
  {
    reason: 'xctest_recorded_failure',
    match: { code: 'XCTEST_RECORDED_FAILURE' },
    verdicts: { sessionFatalReason: 'xctest_recorded_failure' },
  },
  {
    // The runner reported its main thread stuck in abandoned work past the wedge
    // threshold (#1105): only a restart cures it. The per-request recycle budget
    // still bounds how many boots one request pays for.
    reason: 'runner_main_thread_wedged',
    match: { code: RUNNER_WEDGED_RUNNER_CODE },
    verdicts: { sessionFatalReason: 'runner_main_thread_wedged' },
  },
  // ── Startup classification (#2680) ───────────────────────────────────────────────────────────
  // These rows answer "why could the runner not get here at all": `xcodebuild build-for-testing`
  // refusing, and the host preflight that runs before it. They carry a reason and a hint for the
  // caller and no recovery verdicts, because there is no session to invalidate and nothing was sent
  // to resend. Specific rows precede generic ones: the classifier takes the first match.
  //
  // Why these rows are text matchers while the rows above key on a code, a typed field, or a
  // foreign runtime's message:
  // `runnerToolText` reads xcodebuild's own prose because that prose is the only publication these
  // failures have — there is no code and no typed field to key on. Its haystack is deliberately
  // narrow: our message plus the tool's stdout/stderr, never the whole details bag, which also
  // holds the argv we were asked to run (so a caller's own PROVISIONING_PROFILE_SPECIFIER=… would
  // otherwise name a signing cause for an unrelated compile error) and the reason and hint this
  // classifier just published (so a re-wrapped failure would match itself). The DevToolsSecurity
  // row is the other half: where a probe of ours publishes a typed fact, the row keys on that fact
  // alone. `resolveRunnerEarlyExitHint` stays outside this table for the same reason it stays a hint
  // builder — it classifies a runner that DID build and then exited early, whose reason axis is the
  // `BootFailureReason` `classifyBootFailure` already returns, and a build that never produced a
  // binary has no boot to classify.
  {
    // RunnerTests.swift logs `AGENT_DEVICE_RUNNER_LISTENER_FAILED=<NWError>` on bind failure;
    // POSIXErrorCode(rawValue: 48) is Darwin EADDRINUSE.
    reason: 'runner_listener_port_in_use_posix_48',
    match: {
      toolTextLineIncludesAll: [
        'agent_device_runner_listener_failed=',
        'posixerrorcode(rawvalue: 48)',
      ],
    },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.listenerPortInUse.reason,
      hint: 'The runner listener could not bind its assigned port because the address was already in use. Retry runner startup, or close any lingering runner session holding the port.',
      messageSuffix: (details) =>
        typeof details.port === 'number'
          ? `runner listener port ${details.port} is already in use`
          : undefined,
    },
  },
  {
    // A scoped set's simulator is reachable to xcodebuild only through `-DVTSimulatorSetLocation`, a
    // private Xcode user default; an Xcode that stops reading it finds no simulator with that id.
    reason: 'simulator_set_destination_not_found',
    match: {
      toolTextIncludesAll: ['matching the provided destination specifier'],
      details: hasSimulatorSetPath,
    },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.simulatorSetDestinationNotFound.reason,
      hint: 'Check that the simulator still exists in the --ios-simulator-device-set this error names (`xcrun simctl --set <set> list devices`). If it does, the Xcode this error names no longer honors -DVTSimulatorSetLocation, so use a simulator in the default set.',
      messageSuffix: (details) =>
        typeof details.simulatorSetPath === 'string' && typeof details.simulatorUdid === 'string'
          ? `xcodebuild found no simulator ${details.simulatorUdid} in simulator set ${details.simulatorSetPath}${typeof details.xcodeVersion === 'string' ? ` with Xcode ${details.xcodeVersion}` : ''}`
          : undefined,
    },
  },
  {
    // macOS validates Xcode's `DTServiceHub` against a version-restriction entitlement and refuses a
    // build older than itself (AMFI: "disallowed without correct
    // com.apple.private.amfi.version-restriction entitlement version"), so no launch of this Xcode's
    // simulator service can succeed on this host. Require the reported underlying refusal as well
    // as the bless wording: a service-hub interruption alone does not prove this cause (#3963).
    reason: 'simulator_service_hub_bless_refused',
    match: {
      toolTextLineIncludesAll: SIMULATOR_SERVICE_HUB_BLESS_MATCH,
      toolTextIncludesAll: ['dtservicehubclient code=1 "', 'localdeviceconnectionwitherror:'],
    },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.simulatorServiceHubUnavailable.reason,
      hint: 'This Xcode cannot start its simulator service on this macOS: macOS refuses to load its DTServiceHub. Select an Xcode that supports this macOS on the daemon host (`xcode-select -s /Applications/Xcode.app`, or DEVELOPER_DIR=/Applications/Xcode.app for the daemon process), then retry. Updating Xcode is the fix; restarting the runner or clearing derived data cannot change it.',
      messageSuffix: () => 'this Xcode cannot start its simulator service on this macOS',
    },
  },
  {
    reason: 'bundle_identifier_registration_failed',
    match: { toolTextIncludesAll: ['failed registering bundle identifier'] },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.bundleIdentifierAlreadyRegistered.reason,
      hint: 'Set AGENT_DEVICE_IOS_BUNDLE_ID to a unique reverse-DNS value (for example, com.yourname.agentdevice.runner), then retry.',
    },
  },
  {
    // The identifier and its availability have to meet in one line: `App Identifier` and `not
    // available` are two phrases a captured log can carry for reasons that have nothing to do with
    // each other, which is the same hazard the profile rows just gave up (#2688 review).
    reason: 'bundle_identifier_unavailable',
    match: { toolTextLineIncludesAll: ['app identifier', 'not available'] },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.bundleIdentifierAlreadyRegistered.reason,
      hint: 'Set AGENT_DEVICE_IOS_BUNDLE_ID to a unique reverse-DNS value (for example, com.yourname.agentdevice.runner), then retry.',
    },
  },
  {
    reason: 'signing_requires_development_team',
    match: { toolTextIncludesAll: ['requires a development team'] },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.signingNoDevelopmentTeam.reason,
      hint: 'Configure signing in Xcode or set AGENT_DEVICE_IOS_TEAM_ID for physical-device runs.',
    },
  },
  {
    // "conflicting provisioning settings" names a profile while saying the automatic and manual
    // settings disagree, so without this row the profile row below would send the reader to install
    // a profile for a problem that is a settings mismatch. No reason is claimed for it: nothing has
    // captured this failure or proved which lever clears it, and advice the reader cannot follow is
    // worse than the cache-recovery advice the unclassified path already gives (#2680).
    reason: 'conflicting_provisioning_settings_unproven',
    match: { toolTextIncludesAll: ['conflicting provisioning settings'] },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.buildFailedUnclassified.reason,
      hint: RUNNER_CACHE_RECOVERY_HINT,
    },
  },
  {
    // "No profiles for 'com.example' were found" names the bundle id and the absence in one sentence,
    // so the phrase alone is the complaint and needs no second phrase to qualify it.
    reason: 'signing_no_profiles_for_bundle_id',
    match: { toolTextIncludesAll: ['no profiles for'] },
    verdicts: {},
    buildFailure: PROFILE_UNUSABLE,
  },
  // A profile named in the tool's output is only evidence when the output also says what is wrong with
  // that profile, in the same line (#2688 review). One bare `provisioning profile` substring was the
  // shipped sniffer's trigger, and it is a phrase a failing build can print while talking about
  // something else: the codesign command line, a build-settings dump, a note about the profile that was
  // used. Requiring a second phrase somewhere in the same log is no better — a note about the profile
  // used above an unrelated `has expired` certificate warning would then name the profile. Each row
  // below therefore asks for the profile and Xcode's complaint about it on one line, and a failure that
  // merely mentions a profile stays unclassified rather than being sent to install one it already has.
  {
    // Xcode's own signing-error domain beside the profile it rejected: the machine-readable half of its
    // `IDEProvisioningErrorDomain` diagnostics, which accompanies the prose rather than replacing it.
    reason: 'signing_provisioning_profile_xcode_error',
    match: { toolTextLineIncludesAll: ['provisioning profile', 'ideprovisioningerrordomain'] },
    verdicts: {},
    buildFailure: PROFILE_UNUSABLE,
  },
  {
    // "Provisioning profile \"X\" doesn't include application identifier ..." — the profile that is
    // installed but does not cover this app or capability.
    reason: 'signing_provisioning_profile_does_not_cover',
    match: { toolTextLineIncludesAll: ['provisioning profile', "doesn't include"] },
    verdicts: {},
    buildFailure: PROFILE_UNUSABLE,
  },
  {
    // "Provisioning profile \"X\" has expired" — installing it again is not the fix; replacing it is,
    // which is what the hint's "valid" is for. The full phrase, on the profile's own line: `expired`
    // alone is what an expired certificate, a stale session, or a revoked key writes (#2688 review).
    reason: 'signing_provisioning_profile_expired',
    match: { toolTextLineIncludesAll: ['provisioning profile', 'has expired'] },
    verdicts: {},
    buildFailure: PROFILE_UNUSABLE,
  },
  {
    // Signing is involved but nothing above names how: the reason says signing and the hint stays
    // the generic one it has always carried, rather than naming a misconfiguration no rule proved.
    reason: 'signing_unspecified',
    match: { toolTextIncludesAll: ['code signing'] },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.signingUnspecified.reason,
      hint: 'Enable Automatic Signing in Xcode or provide AGENT_DEVICE_IOS_TEAM_ID and optional AGENT_DEVICE_IOS_SIGNING_IDENTITY.',
    },
  },
  {
    reason: 'devtools_security_refused',
    match: { code: 'COMMAND_FAILED', details: hasDevToolsSecurityStatus },
    verdicts: {},
    buildFailure: {
      reason: RUNNER_STARTUP_FAILURE_REASONS.devToolsSecurityDeveloperModeDisabled.reason,
      hint: 'Run `sudo DevToolsSecurity -enable`, then retry the iOS runner. UI test runners start suspended until Xcode/testmanagerd can attach.',
    },
  },
];

function matchesRunnerErrorRule(error: AppError, match: RunnerErrorMatch): boolean {
  if (match.code !== undefined && error.code !== match.code) return false;
  if (match.details !== undefined && !match.details(error.details ?? {})) return false;
  if (match.toolTextIncludesAll) {
    const text = runnerToolText(error);
    if (!match.toolTextIncludesAll.every((part) => text.includes(part))) return false;
  }
  if (
    match.toolTextLineIncludesAll &&
    !matchesRunnerToolTextLine(error, match.toolTextLineIncludesAll)
  ) {
    return false;
  }
  if (!match.foreignMessageIncludesAll) return true;
  const message = `${error.message ?? ''}`.toLowerCase();
  return match.foreignMessageIncludesAll.every((part) => message.includes(part));
}

/**
 * The only text a startup rule may read: our message plus the tool's own `stdout` and `stderr`
 * (#2680). The rest of `details` is deliberately out of reach — `cmd`/`args` describe what we were
 * asked to run, and `reason`/`hint` are this classifier's own output, which a re-wrapped failure
 * would otherwise find and match again.
 */
function runnerToolText(error: AppError): string {
  const details = error.details ?? {};
  return [error.message, details.stdout, details.stderr]
    .filter((part): part is string => typeof part === 'string')
    .join('\n')
    .toLowerCase();
}

/**
 * The same haystack read one line at a time, so a row can require its phrases to be in one sentence
 * rather than merely in one file (#2688 review). A captured build log is thousands of lines long, and
 * two unrelated lines can hold any pair of words.
 */
function matchesRunnerToolTextLine(error: AppError, parts: readonly string[]): boolean {
  return runnerToolText(error)
    .split('\n')
    .some((line) => parts.every((part) => line.includes(part)));
}

function runnerErrorVerdict<Axis extends keyof RunnerErrorVerdicts>(
  error: unknown,
  axis: Axis,
): RunnerErrorVerdicts[Axis] | undefined {
  if (!(error instanceof AppError)) return undefined;
  for (const rule of RUNNER_ERROR_RULES) {
    if (rule.verdicts[axis] === undefined) continue;
    if (matchesRunnerErrorRule(error, rule.match)) return rule.verdicts[axis];
  }
  return undefined;
}

export function isRetryableRunnerError(err: unknown): boolean {
  if (!(err instanceof AppError) || err.code !== 'COMMAND_FAILED') return false;
  return runnerErrorVerdict(err, 'retryable') ?? false;
}

export function shouldRetainRunnerSession(error: unknown): boolean {
  return runnerErrorVerdict(error, 'retainSession') ?? false;
}

export function shouldRecoverRunnerStatus(error: unknown): boolean {
  return runnerErrorVerdict(error, 'postSendRecovery') ?? true;
}

/**
 * What one runner failure proves about the runner's main thread: it is still draining the
 * watchdog-abandoned XCTest work, it has drained, or the failure says nothing either way. The third
 * reading is not a fallback — it is what an unanswered transport failure reports, and what the
 * journal's refusal of a finished `commandId` reports, because that answer was written without the
 * main thread being involved at all.
 */
export type RunnerMainThreadOccupancy = 'occupied' | 'drained' | 'silent';

/**
 * The one verdict for what a runner failure reports about main-thread occupancy.
 *
 * `RUNNER_BUSY` is a fast refusal of this command while abandoned work drains, and
 * `MAIN_THREAD_TIMEOUT` is the timeout the stalling command itself returns, so both report the
 * thread occupied (#2552). Any other structured reply was served by a runner that reached the
 * request, which is evidence the abandoned work drained. Two answers report nothing: a
 * transport-shaped failure never reached the runner, and `COMMAND_ALREADY_FINISHED` is the journal
 * answering from its record, with no execution and therefore no observation of the thread — a
 * repeat refused mid-drain is exactly that case, and reading it as drained would hand off a runner
 * that is still grinding.
 */
export function runnerMainThreadOccupancyReport(error: unknown): RunnerMainThreadOccupancy {
  if (isRunnerBusyError(error) || isRunnerMainThreadTimeoutError(error)) return 'occupied';
  // A transport-shaped failure never reached the runner, so it reports nothing.
  if (!isStructuredRunnerFailure(error)) return 'silent';
  // The journal answered from its own record, so no execution observed the main thread. This is the
  // code the journal stores for a command whose own classification keeps no body; a recorded failure
  // carries its real code and is read as the occupancy that code reports.
  if (error.details?.runnerErrorCode === COMMAND_ALREADY_FINISHED_RUNNER_CODE) return 'silent';
  return 'drained';
}

/**
 * True when the runner's execution watchdog abandoned this command's main-thread work
 * (`MAIN_THREAD_TIMEOUT`). The command ran, so its effect is unknown, not refused.
 */
export function isRunnerMainThreadTimeoutError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.runnerErrorCode === ('MAIN_THREAD_TIMEOUT' satisfies RunnerTableErrorCode)
  );
}

/**
 * True when the runner refused this command outright because watchdog-abandoned XCTest work still
 * occupies its main thread (`RUNNER_BUSY`). Nothing was executed, so a read-only caller may resend
 * once the work drains; `MAIN_THREAD_TIMEOUT` is deliberately excluded because that command already
 * spent its wait.
 */
export function isRunnerBusyError(error: unknown): boolean {
  return runnerErrorVerdict(error, 'drainResend') ?? false;
}

/**
 * True when the runner answered with a structured failure: the reply itself carries the runner's
 * payload, so the command's outcome is known and no lifecycle status probe is needed to recover it.
 * A transport-shaped failure (aborted body, malformed payload, refused connection) answered nothing.
 */
export function isStructuredRunnerFailure(error: unknown): error is AppError {
  return error instanceof AppError && error.details?.runner !== undefined;
}

/**
 * True when usbmuxd answered and the device is simply not attached by cable, or was listed only
 * through its Wi-Fi sync entry — which the runner refuses, so the usbmux transport does not dial it
 * for a device that owns a CoreDevice tunnel (#4107).
 * A CoreDevice-backed device falls back to its network tunnel; an XCTest-backed
 * device has no second route, so this verdict is terminal rather than retryable.
 *
 * Lives here rather than beside the usbmux transport because the retry policy
 * below needs it, and that transport already depends on this module.
 */
export function isUsbmuxDeviceUnattachedError(error: unknown): boolean {
  if (!(error instanceof AppError) || error.code !== 'DEVICE_NOT_FOUND') return false;
  return hasUsbmuxDeviceUnattached(error.details ?? {});
}

/**
 * Default is true and not false: the common failure while the runner boots is an error
 * no rule describes, and giving up on it would fail a command that the connect loop was
 * about to succeed. A rule says false only when waiting cannot help.
 */
export function shouldRetryRunnerConnectError(error: unknown): boolean {
  return runnerErrorVerdict(error, 'connectRetry') ?? true;
}

/**
 * The readiness preflight gave up, so the runner never saw the command: restarting the session and
 * replaying is both safe and the only way out. The marker carries the rule; the message does not.
 */
export function shouldRestartRunnerAfterReadinessPreflight(error: unknown): boolean {
  return runnerErrorVerdict(error, 'restartAfterReadinessPreflight') ?? false;
}

/**
 * The runner refused or never answered on every route, which is what a restored artifact
 * that cannot boot looks like. Deliberately narrow: the recovery it authorises is a clean
 * `xcodebuild` rebuild, so a slow boot, a busy device or a transport failure partway
 * through a command must not pay that price.
 */
export function shouldRebuildCachedRunnerArtifact(error: unknown): boolean {
  return runnerErrorVerdict(error, 'artifactSuspect') ?? false;
}

/**
 * Session-fatal classification for a runner response error: when defined, the
 * cached runner session must be invalidated with this reason instead of being
 * reused (see ADR 0005).
 */
export function resolveRunnerFatalErrorReason(error: unknown): string | undefined {
  return runnerErrorVerdict(error, 'sessionFatalReason');
}

/**
 * A connect-shaped failure that lets the session restart and resend `command`, rather than probing a
 * runner that never accepted the connection. The connect loop posts the command on every attempt, so
 * its failure restarts only when no attempt could have written the command, or when the command is
 * read-only: a POST that timed out after it was written is no proof the
 * command did not run, and a mutation is never resent on it.
 */
export function shouldRestartRunnerBeforeCommandSend(
  error: unknown,
  command: RunnerCommand,
): boolean {
  if (!(runnerErrorVerdict(error, 'restartBeforeSend') ?? false)) return false;
  return resolveFirstAttemptDispatch(error) === 'no' || isReadOnlyRunnerCommand(command);
}

/**
 * The recovery table places this failure before the runner received the command: a connect-shaped
 * failure or readiness-preflight give-up (both replayed after a restart), or a `RUNNER_BUSY`
 * refusal. The command never ran, so its failure discloses `dispatched: no`.
 */
export function isRunnerPreSendRefusal(error: unknown): boolean {
  return (
    ((runnerErrorVerdict(error, 'restartBeforeSend') ?? false) &&
      isRunnerCommandProvablyUnwritten(error)) ||
    shouldRestartRunnerAfterReadinessPreflight(error) ||
    isRunnerBusyError(error)
  );
}

/**
 * Whether a connect attempt provably wrote nothing: its transport disclosed `dispatched: no`, or
 * the connection was refused (`ECONNREFUSED` on every address), which happens before a request
 * byte leaves.
 */
export function isRunnerCommandProvablyUnwritten(error: unknown): boolean {
  if (error instanceof AppError && error.details?.dispatched === 'no') return true;
  return isConnectionRefused(error, 0);
}

/** What a failed connect attempt proves about writing the command: `no` only with that proof. */
export function resolveFirstAttemptDispatch(error: unknown): DispatchDisclosure {
  return isRunnerCommandProvablyUnwritten(error) ? 'no' : 'unknown';
}

function isConnectionRefused(error: unknown, depth: number): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  if ((error as { code?: unknown }).code === 'ECONNREFUSED') return true;
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.every((inner) => isConnectionRefused(inner, depth + 1));
  }
  return isConnectionRefused((error as { cause?: unknown }).cause, depth + 1);
}

/**
 * The one classifier for "the runner did not reach the point of serving a command" (#2680). Every
 * path that stops the runner before it answers a request routes its failure through here, so the
 * reason a caller sees is produced by the same rows that produce the hint beside it — a reason is
 * never inferred from a hint's wording, and an unproven cause is never claimed.
 *
 * Callers publish the pair as `details.reason` plus the top-level hint on a `COMMAND_FAILED`; the
 * code is `COMMAND_FAILED` for every reason, so the reason is the assertion.
 */
export function classifyRunnerStartupFailure(error: unknown): RunnerStartupClassification {
  if (error instanceof AppError) {
    for (const rule of RUNNER_ERROR_RULES) {
      const buildFailure = rule.buildFailure;
      if (!buildFailure) continue;
      if (matchesRunnerErrorRule(error, rule.match)) {
        return {
          reason: buildFailure.reason,
          hint: buildFailure.hint,
          messageSuffix: buildFailure.messageSuffix?.(error.details ?? {}),
          matched: true,
        };
      }
    }
  }
  return {
    reason: RUNNER_STARTUP_FAILURE_REASONS.buildFailedUnclassified.reason,
    hint: RUNNER_CACHE_RECOVERY_HINT,
    matched: false,
  };
}

/**
 * The verdict, the advice beside it, and whether a row reached either (#2690 review). `matched` is
 * half the answer rather than an implementation detail: `build_failed_unclassified`
 * is also what a row that deliberately claims no cause publishes, so reading the reason alone cannot
 * tell "nothing spoke" from "a row spoke and declined to name a cause".
 */
export type RunnerStartupClassification = Readonly<{
  reason: RunnerStartupFailureReason;
  hint: string;
  /**
   * The cause in the tool's own words, when the matched row declares one ({@link RunnerErrorRule}). A
   * caller publishing a sentence about this failure appends it, so the words naming the cause come from
   * the same row that named the reason — never from a failure site choosing its own phrasing.
   */
  messageSuffix?: string;
  /**
   * False only when no rule row matched at all. The catch that publishes this verdict carries it on
   * `details.startupRuleMatched`, which is the half a caller cannot recover from the reason alone.
   */
  matched: boolean;
}>;

/**
 * What the startup carries forward from the device so a later failure can say what the phone said
 * (#2683). The one thing that stops a run up front is a disabled Developer Mode toggle, which no
 * later step can change; everything else the device reports is only worth publishing beside the
 * failure it explains.
 */
export type IosRunnerDeviceStates = Readonly<{
  developerMode: IosDeveloperModeState;
  developerDiskImage: IosDeveloperDiskImageState;
  /** The remedy for an unavailable image, worded by `core/devicectl.ts` and read, not rewritten. */
  developerDiskImageHint: string;
  passcodeRequired?: boolean;
}>;

/**
 * The device's turn on a startup failure (#2683, #2690 review), applied by the session's startup
 * catch so it reaches every path that stops a runner before it serves a command: a cold build, a warm
 * derived cache that fails at install, or an external xctestrun that never launches. The phone's own
 * state rides along as `details.developerDiskImage` on all of them, because it is a fact whoever is
 * reading this failure wants.
 *
 * It becomes the *reason* only when the failure carries no reason of its own and no rule row matched.
 * `devicectl` reports the image only while the tunnel is up and the phone is booted, so an
 * unavailable reading that reached here is a fact about the device rather than a snapshot of a sleeping
 * phone — but a failure that already named a cause, or that a row looked at and declined to name one
 * for, outranks a state that may have been cleared before the failure was written down. And a command
 * the host killed at its own deadline says nothing about the device either: the build that never
 * finished cannot have been refused for want of developer support, so a timeout outranks a state too.
 * An error that is not an `AppError` comes back untouched: a cancellation and a foreign failure keep
 * their identity.
 */
export function enrichRunnerStartupFailureWithDeviceStates(
  error: unknown,
  states: IosRunnerDeviceStates | undefined,
): unknown {
  if (!states || !(error instanceof AppError)) return error;
  const details: AppErrorDetails = {
    ...error.details,
    developerDiskImage: states.developerDiskImage,
  };
  if (states.passcodeRequired !== undefined) details.passcodeRequired = states.passcodeRequired;
  const unclaimed = claimedStartupFailureReason(error) === undefined;
  if (
    unclaimed &&
    states.developerDiskImage === 'unavailable' &&
    !startupFailureRuleMatched(error) &&
    !startupFailureHostDeadlineHit(error)
  ) {
    details.reason = RUNNER_STARTUP_FAILURE_REASONS.deviceDeveloperDiskImageUnavailable.reason;
    details.hint = states.developerDiskImageHint;
  } else if (
    states.passcodeRequired === true &&
    (unclaimed || typeof error.details?.runnerConnectFailureReason === 'string')
  ) {
    details.hint = 'Unlock the device and retry.';
  }
  return new AppError(error.code, error.message, details, error.cause);
}

/**
 * The reason a startup failure already carries, discounting the placeholder the classifier publishes
 * when nothing proved a cause. Without this discount the build catch's own
 * `build_failed_unclassified` would read as a claimed cause and silence the device everywhere.
 */
function claimedStartupFailureReason(error: AppError): RunnerStartupFailureReason | undefined {
  const reason = error.details?.reason;
  const unclassified = RUNNER_STARTUP_FAILURE_REASONS.buildFailedUnclassified.reason;
  return typeof reason === 'string' && reason !== unclassified
    ? (reason as RunnerStartupFailureReason)
    : undefined;
}

/**
 * Whether the host's own execution deadline ended the command behind this failure. A build the host
 * killed at `buildTimeoutMs` reaches the startup catch as `build_failed_unclassified` with nothing
 * matched, and an unavailable image sitting on the device would then be named as the cause of a build
 * that was simply too slow (#2690 review). A catch that published a classification carries the answer
 * in `details.startupHostDeadlineHit` for the same reason it carries `startupRuleMatched`: its wrapper
 * buries the tool error a level too deep to inspect. A failure that never passed through such a catch
 * is read here, where the exec's own `timeoutMs` detail is still in reach.
 */
function startupFailureHostDeadlineHit(error: AppError): boolean {
  const published = error.details?.startupHostDeadlineHit;
  return typeof published === 'boolean' ? published : isCommandTimeoutError(error);
}

/**
 * Whether a rule row already reached this failure. A catch that published a classification carries its
 * own answer in `details.startupRuleMatched`, because its wrapper keeps the tool's text one level too
 * deep for the rows to read again — re-classifying the wrapper would report "nothing matched" for a
 * failure whose cause a row had just declined to name (#2690 review). A failure that never passed
 * through such a catch is classified here, which is the same answer its own publisher would have given.
 */
function startupFailureRuleMatched(error: AppError): boolean {
  const published = error.details?.startupRuleMatched;
  return typeof published === 'boolean' ? published : classifyRunnerStartupFailure(error).matched;
}
