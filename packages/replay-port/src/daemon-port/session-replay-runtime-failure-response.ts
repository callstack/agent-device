import type { SessionAction } from '@agent-device/contracts/session';
import { ANDROID_TEXT_CHANNEL_REASONS } from '@agent-device/contracts/input-validation';
import { DEVICE_INVENTORY_REFUSAL_REASONS } from '@agent-device/contracts/device';
import { BOUNDED_COMPOSITE_REASONS, readDispatchDisclosure } from '@agent-device/kernel/errors';
import {
  scrubReplayVarValues,
  type ReplayVarScrubEntry,
} from '@agent-device/contracts/replay-divergence-data';
import { formatReplayReportActionLabel } from '@agent-device/replay-port/session-replay-report-action';
import type { SnapshotDiagnosticsSummary } from '@agent-device/contracts/capture';
import { buildDisplayPositionals } from '@agent-device/session-journal/session-event-action';
import { type DaemonResponse } from '@agent-device/kernel/contracts';

export type ReplayFailureCause = Extract<DaemonResponse, { ok: false }>['error'];

/**
 * Recovery hint for flow-owned session opens: `replay`/`test` accept `--test-ime` themselves
 * and pass the opt-in to the sessions their flow opens.
 */
export const ANDROID_TEST_IME_FLOW_HINT =
  'On emulators the test IME activates automatically; on real devices pass `--test-ime` to this test/replay run to enable it for the sessions the flow opens (see `agent-device doctor` for the current IME state).';

export function hoistReplayFailureCauseDiagnosticMeta(
  error: ReplayFailureCause,
): ReplayFailureCause {
  const cause: ReplayFailureCause = {
    ...error,
    hint: error.hint ?? readStringDetail(error.details, 'hint'),
    diagnosticId: error.diagnosticId ?? readStringDetail(error.details, 'diagnosticId'),
    logPath: error.logPath ?? readStringDetail(error.details, 'logPath'),
  };
  return rewriteAndroidTestImeFlowHint(cause);
}

/**
 * The Android platform states the `open --test-ime` recovery because it sees one
 * dispatched session-open; a flow caller cannot run `open`, so on this surface the
 * recovery is the `test`/`replay` flag itself. Keyed on the typed reason only.
 */
function rewriteAndroidTestImeFlowHint(error: ReplayFailureCause): ReplayFailureCause {
  if (error.details?.reason !== ANDROID_TEXT_CHANNEL_REASONS.shellTextUnsupported.reason)
    return error;
  return { ...error, hint: ANDROID_TEST_IME_FLOW_HINT };
}

export function buildReplayDivergenceFailureResponse(params: {
  error: ReplayFailureCause;
  action: SessionAction;
  step: number;
  replayPath: string;
  artifactPaths: string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  divergence: unknown;
  scrubVars: readonly ReplayVarScrubEntry[];
}): DaemonResponse {
  const {
    error,
    action,
    step,
    replayPath,
    artifactPaths,
    snapshotDiagnostics,
    divergence,
    scrubVars,
  } = params;
  return buildReplayDivergenceFailureResponseFromDescriptor({
    error,
    actionLabel: formatReplayReportActionLabel(action),
    action: action.command,
    positionals: buildDisplayPositionals(action) ?? [],
    step,
    replayPath,
    artifactPaths,
    snapshotDiagnostics,
    divergence,
    scrubVars,
  });
}

export function buildReplayDivergenceFailureResponseFromDescriptor(params: {
  error: ReplayFailureCause;
  actionLabel: string;
  action: string;
  positionals: string[];
  step: number;
  replayPath: string;
  artifactPaths: string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  divergence: unknown;
  scrubVars: readonly ReplayVarScrubEntry[];
  /**
   * Composable warnings accumulated before the failing step (skipped `optional`
   * steps, capture degradations). They describe the run, not this step's cause,
   * so they ride at response-error level rather than through the cause allowlist.
   */
  warnings?: readonly string[];
}): DaemonResponse {
  const {
    error,
    actionLabel,
    action,
    positionals,
    step,
    replayPath,
    artifactPaths,
    snapshotDiagnostics,
    divergence,
    scrubVars,
    warnings,
  } = params;
  return {
    ok: false,
    error: {
      code: 'REPLAY_DIVERGENCE',
      message: scrubReplayVarValues(
        `Replay failed at step ${step} (${actionLabel}): ${error.message}`,
        scrubVars,
      ),
      hint: error.hint === undefined ? undefined : scrubReplayVarValues(error.hint, scrubVars),
      diagnosticId: error.diagnosticId,
      logPath: error.logPath,
      ...(error.retriable !== undefined ? { retriable: error.retriable } : {}),
      ...(error.supportedOn !== undefined ? { supportedOn: error.supportedOn } : {}),
      details: {
        ...pickSafeCauseDetails(error.details, scrubVars),
        replayPath,
        step,
        action,
        positionals,
        artifactPaths,
        ...(snapshotDiagnostics ? { snapshotDiagnostics } : {}),
        ...(warnings && warnings.length > 0
          ? { warnings: warnings.map((warning) => scrubReplayVarValues(warning, scrubVars)) }
          : {}),
        divergence,
      },
    },
  };
}

function readStringDetail(
  details: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = details?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const SAFE_CAUSE_DETAIL_KEYS = [
  'adbFailure',
  'reason',
  'recovery',
  'retriable',
  'runnerConnectFailureReason',
  'snapshotQuality',
  'supportedOn',
  'systemSurface',
  'verdictReasonCode',
] as const;

// Free text a cause may echo from the device, such as a sparse capture verdict, so it is scrubbed.
const SCRUBBED_CAUSE_DETAIL_KEYS = ['verdictReason'] as const;

function pickSafeCauseDetails(
  details: Record<string, unknown> | undefined,
  scrubVars: readonly ReplayVarScrubEntry[],
): Record<string, unknown> {
  if (!details) return {};
  const safe: Record<string, unknown> = {};
  if (details.reason === DEVICE_INVENTORY_REFUSAL_REASONS.apksimAdbEndpoint.reason) {
    const dispatched = readDispatchDisclosure(details);
    if (dispatched) safe.dispatched = dispatched;
  }
  for (const key of SAFE_CAUSE_DETAIL_KEYS) {
    if (details[key] !== undefined) safe[key] = details[key];
  }
  for (const key of SCRUBBED_CAUSE_DETAIL_KEYS) {
    const value = readStringDetail(details, key);
    if (value !== undefined) safe[key] = scrubReplayVarValues(value, scrubVars);
  }
  return { ...safe, ...pickCleanupFailedSteps(details, scrubVars), ...pickBoundedRefusal(details) };
}

function pickCleanupFailedSteps(
  details: Record<string, unknown>,
  scrubVars: readonly ReplayVarScrubEntry[],
): Record<string, unknown> {
  const steps = details.failedSteps;
  if (details.reason !== 'session_cleanup_incomplete' || !Array.isArray(steps)) return {};
  if (!steps.every((step) => typeof step === 'string')) return {};
  return { failedSteps: steps.map((step: string) => scrubReplayVarValues(step, scrubVars)) };
}

function pickBoundedRefusal(details: Record<string, unknown>): Record<string, unknown> {
  if (details.reason !== BOUNDED_COMPOSITE_REASONS.resourceUnsupported.reason) return {};
  const safe: Record<string, unknown> = {};
  if (details.dispatched === 'no') safe.dispatched = 'no';
  const shape = readStringDetail(details, 'shape');
  if (shape !== undefined) safe.shape = shape;
  const commandName = readStringDetail(details, 'standaloneCommandName');
  if (commandName !== undefined) safe.standaloneCommandName = commandName;
  return safe;
}
