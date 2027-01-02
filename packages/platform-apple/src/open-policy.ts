import type {
  LaunchConfirmationAbsent,
  LaunchConfirmationOutcome,
  LaunchConfirmationProbeFailure,
  OpenApplicationInput,
  OpenApplicationOutcome,
  OpenApplicationRunnerDemand,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { isIosFamily, isTvOsDevice, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { resolveAppleSimulatorRunnerDemand } from './runner-demand.ts';
import {
  hasSimulatorBridge,
  isProvenNotRunning,
  type LaunchObservation,
  type LaunchObservationOptions,
  type LaunchObservationPort,
} from './snapshot-observability.ts';
import type { LaunchConfirmationAttempt } from './launch-confirmation.ts';

const OPEN_POLICY_REASONS = {
  // The Simulator has not completed the launch URL; an "Open in" prompt may still be waiting.
  launchConfirmationUnanswered: { reason: 'launch_confirmation_unanswered' },
} as const satisfies ReasonTable<'open'>;

const POST_OPEN_SETTLE_MS = 300;

/**
 * How many times the settle reads and answers the confirmation. Two: the first answer can die with
 * the runner session that raised it, which is the state where handing the launch URL again is the
 * only thing left. A third round would cost another runner command and another observation for a
 * device that has now refused twice.
 */
const LAUNCH_CONFIRMATION_ROUNDS = 2;

type HeldLaunchOutcome = Readonly<{
  observed: LaunchObservation | undefined;
  report?: LaunchConfirmationOutcome;
  /** The probe step that failed or went unverified when no report exists; the state is unknown. */
  probeFailure?: LaunchConfirmationProbeFailure;
  /** The launch has no process, or its recognized confirmation remains visible. */
  unanswered: boolean;
}>;

type HeldLaunchRound = Readonly<{
  observed: LaunchObservation | undefined;
  report?: LaunchConfirmationOutcome;
  probeFailure?: LaunchConfirmationProbeFailure;
  /** Whether an accept has run or been attempted; only an accept can change what the bridge sees. */
  acceptAttempted: boolean;
  confirmationStillPresent: boolean;
}>;

export type MutableOpenTiming = {
  -readonly [Key in keyof OpenApplicationOutcome['timing']]: OpenApplicationOutcome['timing'][Key];
};

export type RunnerPrewarmPolicy = Readonly<{
  runnerDemand?: OpenApplicationRunnerDemand;
  shouldPrewarmRunner: boolean;
  awaitPrewarmAfterOpen: boolean;
}>;

/** A daemon that drives the device without XCTest starts no runner, whatever the plan holds. */
export const NATIVE_ONLY_PREWARM_POLICY: RunnerPrewarmPolicy = Object.freeze({
  runnerDemand: 'none',
  shouldPrewarmRunner: false,
  awaitPrewarmAfterOpen: false,
});

/**
 * Only a local Simulator has a runner-free observation path (the host AX bridge), so only it
 * consults the plan and never waits for runner readiness after the open: bridge observation does
 * not need it, and the first runner-dependent command awaits the same startup under the runner
 * session lock. Physical devices keep their runner lifecycle unchanged.
 */
export function resolveRunnerPrewarmPolicy(
  device: DeviceInfo,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
): RunnerPrewarmPolicy {
  // Only a Simulator with the host AX bridge has a runner-free observation path, so only it
  // consults the plan and skips the relaunch wait; every other Apple target keeps its lifecycle.
  const bridge = localIosSimulator && hasSimulatorBridge(device);
  const runnerDemand = bridge
    ? resolveAppleSimulatorRunnerDemand(input.execution.plannedOperations)
    : undefined;
  const shouldPrewarmRunner =
    isIosFamily(device) &&
    input.surface === 'app' &&
    input.positionals.length > 0 &&
    Boolean(input.appBundleId) &&
    runnerDemand !== 'none';
  return {
    ...(runnerDemand ? { runnerDemand } : {}),
    shouldPrewarmRunner,
    awaitPrewarmAfterOpen: input.relaunch && !bridge,
  };
}

/**
 * A proven observation-only plan keeps no runner it did not ask for: a speculative one (an earlier
 * prewarm no command has used) is released through the runner owner, in the background so the
 * observation path never waits for a runner to stop either.
 */
export function releaseSpeculativeRunner(
  host: Pick<PlatformRuntimeHost, 'appleApplications'>,
  binding: Readonly<{ device: DeviceInfo }>,
  input: OpenApplicationInput,
  policy: RunnerPrewarmPolicy,
): void {
  if (policy.runnerDemand !== 'none') return;
  void host.appleApplications
    .releaseSpeculativeRunner(binding.device, input.execution)
    .catch(() => {});
}

/**
 * Lets the opened app become observable before the open returns. A local Simulator asks its AX
 * bridge once the app's discovery settles, bounded by the discovery's own deadline and the
 * launch-transition windows the bridge itself defines, so the first observation never pays the
 * launch and never falls back to a runner start for it. Any other device, or a Simulator whose
 * bridge cannot answer, keeps the fixed settle.
 *
 * A launch the bridge cannot read as up may be a launch URL SpringBoard holds behind a
 * confirmation, so any verdict short of `observable` — including a target discovery that failed on
 * its own deadline — reads the sheet. Only a verdict that proves the app up skips the read, and a
 * sheet that is not there costs one 3-second presentation window. While iOS still owes a confirmation
 * for the URL, the sheet can cover an app the bridge just read as up, so the sheet is read then too.
 *
 * An accept is the only answer that changes the device, so only its outcome is re-observed: the URL
 * is in flight and this open is the only one that knows whether it landed. When the app is then
 * proven not running, the accept died with the runner session that raised it or the device dropped a
 * held URL, and the URL is handed over again and read once more. A launch still proven not running
 * afterwards fails the open with `launch_confirmation_unanswered` rather than returning green to a
 * session whose every later command then fails `app is not running`. A recognized prompt still
 * visible after a failed accept also fails the open, even if the app is running. With no prompt,
 * tvOS checks the target through XCTest and fails only if it stays stopped. An unrecognized prompt
 * or unresolved URL owner reports `launchConfirmation: 'unanswered'` with its typed reason, because the
 * prompt is on the screen the caller still has to answer. A step that failed or went unverified
 * settles to the unknown prompt state, which the daemon turns into a check-with-`alert get`
 * warning; `applyAttemptReport` owns that reporting rule and its one lookup exception. An
 * unresolved owner spends both the 3-second presentation window and the bounded URL-owner lookup.
 */
export async function settleAppleOpen(
  host: Pick<PlatformRuntimeHost, 'clock'>,
  binding: Readonly<{ device: DeviceInfo; signal: AbortSignal }>,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
  launch: Readonly<{
    observation?: LaunchObservationPort;
    answerConfirmation?: () => Promise<LaunchConfirmationAttempt>;
    redispatchLaunchUrl?: () => Promise<void>;
    /** Whether iOS still has to ask before it opens the launch URL; absent for a URL it never holds. */
    confirmationExpected?: () => Promise<boolean>;
    /** The device may hold this launch behind a confirmation that nothing here can read. */
    confirmationUnreadable?: boolean;
  }>,
  timing: MutableOpenTiming,
): Promise<LaunchConfirmationOutcome | LaunchConfirmationAbsent | undefined> {
  const startedAtMs = Date.now();
  const observe = async (options?: LaunchObservationOptions) =>
    await observeLaunchedApp(binding, input, localIosSimulator, launch.observation, options);
  // An open circuit would send every URL open through the whole alert window, so the first
  // observation of one asks the bridge once more.
  let observed = await observe({ readDisabledBridgeOnce: launch.answerConfirmation !== undefined });
  const mayBeCovered =
    observed?.observation !== 'observable' || (await launch.confirmationExpected?.()) === true;
  let report: LaunchConfirmationOutcome | undefined;
  let probeFailure: LaunchConfirmationProbeFailure | undefined;
  const answer = launch.answerConfirmation;
  const held =
    answer && mayBeCovered
      ? await answerHeldLaunch(answer, launch.redispatchLaunchUrl, observe, observed)
      : undefined;
  if (held) {
    timing.runnerDemand = 'required';
    report = held.report;
    probeFailure = held.probeFailure;
    observed = held.observed;
    if (held.unanswered || (isTvOsDevice(binding.device) && isProvenNotRunning(observed))) {
      throw new AppError(
        'COMMAND_FAILED',
        `The Simulator has not completed the launch URL for ${input.appBundleId}.`,
        {
          reason: OPEN_POLICY_REASONS.launchConfirmationUnanswered.reason,
          appBundleId: input.appBundleId,
          hint: 'The Simulator may still be holding an "Open in" prompt, or the answer died with the runner session that raised it. Inspect the current alert before deciding on another action.',
        },
      );
    }
  }
  if (mayBeCovered && launch.confirmationUnreadable) probeFailure = 'unsupported';
  if (localIosSimulator && observed?.observation !== 'observable') {
    await host.clock.sleep(POST_OPEN_SETTLE_MS, binding.signal);
  }
  recordLaunchObservation(timing, observed, startedAtMs);
  // `applyAttemptReport` keeps the two arms exclusive, so this picks the final state directly.
  if (report) return report;
  if (probeFailure) return { launchConfirmationProbeFailure: probeFailure };
  return undefined;
}

function recordLaunchObservation(
  timing: MutableOpenTiming,
  observed: LaunchObservation | undefined,
  startedAtMs: number,
): void {
  if (observed) {
    timing.postOpenObservation = observed.observation;
    if (observed.observation === 'probe-failed') {
      timing.postOpenObservationFailure = observed.failure;
    }
  }
  timing.postOpenSettleDurationMs = Math.max(0, Date.now() - startedAtMs);
}

/**
 * Reads and answers the confirmation the launch may be held behind. Once an accept has
 * been attempted the launch URL is in flight and only this open knows whether it landed — an accept
 * that reported failure died with the runner session that raised it, and one that reported success
 * can still leave the device having dropped a held URL. Either way, an app then proven to have no
 * process is a launch that was lost, so the URL is handed over again and read once more.
 *
 * Every step keeps the bound it already had: `openurl` at `IOS_SIMULATOR_OPENURL_TIMEOUT_MS`, the
 * read and accept at the runner's alert timeouts (an accept the runner watchdog abandoned is pressed
 * again only while the request's deadline holds another press and its read), and the observation at the discovery deadline and
 * the bridge's own launch-transition windows. Nothing here adds an unbounded wait.
 */
async function answerHeldLaunch(
  answer: () => Promise<LaunchConfirmationAttempt>,
  redispatchLaunchUrl: (() => Promise<void>) | undefined,
  observe: () => Promise<LaunchObservation | undefined>,
  observed: LaunchObservation | undefined,
): Promise<HeldLaunchOutcome> {
  let round: HeldLaunchRound = {
    observed,
    acceptAttempted: false,
    confirmationStillPresent: false,
  };
  for (let roundIndex = 0; roundIndex < LAUNCH_CONFIRMATION_ROUNDS; roundIndex += 1) {
    round = await answerConfirmationOnce(answer, observe, round);
    const lastRound = roundIndex === LAUNCH_CONFIRMATION_ROUNDS - 1;
    if (
      round.confirmationStillPresent ||
      lastRound ||
      !acceptLeftTheUrlInFlight(round) ||
      !redispatchLaunchUrl
    )
      break;
    await redispatchLaunchUrl();
  }
  return {
    observed: round.observed,
    report: round.report,
    probeFailure: round.probeFailure,
    unanswered: acceptLeftTheUrlInFlight(round) || round.confirmationStillPresent,
  };
}

async function answerConfirmationOnce(
  answer: () => Promise<LaunchConfirmationAttempt>,
  observe: () => Promise<LaunchObservation | undefined>,
  round: HeldLaunchRound,
): Promise<HeldLaunchRound> {
  const attempt = await answer();
  const confirmationStillPresent =
    attempt.outcome === 'unanswered' && attempt.reason === 'alert-still-present';
  const acceptAttempted = round.acceptAttempted || acceptWasAttempted(attempt);
  const reported = applyAttemptReport(round, attempt);
  if (!acceptAttempted) {
    // A tvOS launch has no bridge verdict. A prompt-free poll reads the target without activation.
    return {
      observed:
        attempt.outcome === 'absent' ? (attempt.observed ?? round.observed) : round.observed,
      ...reported,
      acceptAttempted,
      confirmationStillPresent,
    };
  }
  return {
    observed: await observe(),
    ...reported,
    acceptAttempted,
    confirmationStillPresent,
  };
}

/**
 * What one attempt itself shows the settle: a confirmation it saw, the step whose failure left the
 * prompt state unknown, or nothing. A failed URL-owner lookup shows `url-owner-unresolved`: the
 * owner was never resolved, which is what the caller has to know.
 */
type AttemptSettlement =
  | Readonly<{ seen: LaunchConfirmationOutcome }>
  | Readonly<{ probeFailure: LaunchConfirmationProbeFailure }>
  | Readonly<Record<string, never>>;

function settleAttempt(attempt: LaunchConfirmationAttempt): AttemptSettlement {
  switch (attempt.outcome) {
    case 'accepted':
      return { seen: { launchConfirmation: 'accepted' } };
    case 'absent':
      return {};
    case 'unreadable':
      if (attempt.step === 'url-owner') {
        return {
          seen: {
            launchConfirmation: 'unanswered',
            launchConfirmationReason: 'url-owner-unresolved',
          },
        };
      }
      return { probeFailure: attempt.step };
    case 'unanswered':
      if (attempt.reason === 'alert-still-present') return {};
      return {
        seen: { launchConfirmation: 'unanswered', launchConfirmationReason: attempt.reason },
      };
  }
}

/**
 * The one rule mapping an answer attempt to what the settle reports. Every attempt states the
 * latest the probe knows: a seen confirmation replaces the report, a step that failed or went
 * unverified (`alert-read`, `alert-accept` or `runner`) replaces it with the unknown state, and a
 * completed probe that saw nothing resolves the unknown and keeps any confirmation already seen —
 * an accepted is a completed action the caller owns. The one exception to the failed-step rule is
 * `url-owner`: that lookup ran and answered nothing usable, so it reports the seen outcome
 * `url-owner-unresolved`. An `alert-still-present` attempt belongs to the failed-accept path,
 * which fails the open outright.
 */
export function applyAttemptReport(
  previous: Readonly<{
    report?: LaunchConfirmationOutcome;
    probeFailure?: LaunchConfirmationProbeFailure;
  }>,
  attempt: LaunchConfirmationAttempt,
): Readonly<{
  report?: LaunchConfirmationOutcome;
  probeFailure?: LaunchConfirmationProbeFailure;
}> {
  const settled = settleAttempt(attempt);
  if ('seen' in settled) return { report: settled.seen, probeFailure: undefined };
  if ('probeFailure' in settled) {
    return { report: undefined, probeFailure: settled.probeFailure };
  }
  return { report: previous.report, probeFailure: undefined };
}

/**
 * An app proven to have no process after an accept is a launch this open still owns the URL for:
 * the hand-off or the answer did not land, so handing it over again is what is left.
 */
function acceptLeftTheUrlInFlight(round: HeldLaunchRound): boolean {
  return round.acceptAttempted && isProvenNotRunning(round.observed);
}

function acceptWasAttempted(attempt: LaunchConfirmationAttempt): boolean {
  return (
    attempt.outcome === 'accepted' ||
    (attempt.outcome === 'unanswered' && attempt.reason === 'alert-still-present') ||
    (attempt.outcome === 'unreadable' && attempt.step === 'alert-accept')
  );
}

async function observeLaunchedApp(
  binding: Readonly<{ device: DeviceInfo; signal: AbortSignal }>,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
  observation: LaunchObservationPort | undefined,
  options: LaunchObservationOptions | undefined,
): Promise<LaunchObservation | undefined> {
  if (!localIosSimulator || !hasSimulatorBridge(binding.device)) return undefined;
  if (!observation || !input.appBundleId) return undefined;
  return await observation.awaitObservable(
    binding.device,
    input.appBundleId,
    binding.signal,
    options,
  );
}
