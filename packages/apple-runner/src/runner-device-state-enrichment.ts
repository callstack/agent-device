import { AppError, type AppErrorDetails } from '@agent-device/kernel/errors';
import { isCommandTimeoutError } from './host.ts';
import {
  classifyRunnerStartupFailure,
  RUNNER_STARTUP_FAILURE_REASONS,
  type IosRunnerDeviceStates,
  type RunnerStartupFailureReason,
} from './runner-error-classification.ts';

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
