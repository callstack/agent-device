import {
  AppError,
  normalizeError,
  readDispatchDisclosure,
  readErrorCandidateViews,
  type DispatchDisclosure,
  type ErrorCandidateView,
  type NormalizedError,
} from '@agent-device/kernel/errors';
import { readResponseWarnings } from '@agent-device/kernel/success-text';
import type { OutputReader } from '../output-common.ts';
import { formatReplayDivergenceReport } from '@agent-device/contracts/replay-divergence-data';
import { collapseWarningText, pinnedRefText } from '../output-common.ts';

/**
 * A failure as the CLI prints it on stderr. `summary` is one line that carries the code, the
 * message, the typed dispatch fact and the Next step, so it stays complete when a caller keeps
 * only the first or the last line. The writer prints it first and, when any `body` line or
 * other output follows, prints it again last.
 */
export type HumanErrorView = {
  summary: string;
  body: string[];
};

export type HumanErrorOptions = {
  /** Append the raw details dump (the `--debug` tier). */
  showDetails?: boolean;
  /**
   * Who reads the text. `terminal` (the default) is a person or script at the CLI. `model` is
   * an agent reading a tool result: the typed `details.reason` joins the code and the summary
   * stays one line.
   */
  reader?: OutputReader;
  /** The failing command's synopsis, such as `agent-device fill <target> <text>`. */
  synopsis?: string;
};

const SUMMARY_MESSAGE_LIMIT = 300;
const INLINE_CANDIDATE_LIMIT = 3;

const DISPATCH_SENTENCE: Record<DispatchDisclosure, string> = {
  no: 'Not dispatched.',
  unknown: 'May have reached the device.',
};

/** Resolved here, from the final disclosure, so no earlier layer's hint can contradict it. */
const OBSERVE_FIRST_STEP = 'Run snapshot to check the screen before you retry.';

export function formatHumanError(
  err: AppError | NormalizedError,
  options: HumanErrorOptions = {},
): HumanErrorView {
  const normalized = err instanceof AppError ? normalizeError(err) : err;
  const candidateViews = readErrorCandidateViews(normalized.details);
  const inlineCandidates =
    normalized.code === 'AMBIGUOUS_MATCH' ? readInlineCandidates(candidateViews) : undefined;
  const forModel = options.reader === 'model';
  const { summary, truncated } = formatSummary(
    normalized,
    inlineCandidates,
    options.synopsis,
    forModel,
  );
  return {
    summary,
    body: formatBody(normalized, {
      fullMessage: truncated,
      candidateViews: inlineCandidates ? [] : candidateViews,
      showDetails: options.showDetails,
    }),
  };
}

function formatSummary(
  normalized: NormalizedError,
  inlineCandidates: string[] | undefined,
  synopsis: string | undefined,
  withReason: boolean,
): { summary: string; truncated: boolean } {
  const dispatched = readDispatchDisclosure(normalized.details);
  const message = oneLine(normalized.message);
  const shown =
    message.length > SUMMARY_MESSAGE_LIMIT
      ? `${message.slice(0, SUMMARY_MESSAGE_LIMIT)}…`
      : message;
  const next = nextStep(normalized, dispatched, inlineCandidates, synopsis);
  const reason = withReason ? readReason(normalized) : undefined;
  const label = reason ? `${normalized.code}, ${reason}` : normalized.code;
  const summary = [
    `Error (${label}): ${withFullStop(shown)}`,
    ...(dispatched ? [DISPATCH_SENTENCE[dispatched]] : []),
    ...(next ? [`Next: ${next}`] : []),
  ].join(' ');
  return { summary, truncated: shown !== message };
}

/**
 * The Next step: the hint, sharpened by typed facts. An ambiguous match with two or three
 * candidates lists them so the step names the ref to act on; an INVALID_ARGS failure adds the
 * command's synopsis; and a failure that may have reached the device starts with the
 * observe-first step, whatever hint an earlier layer resolved.
 */
function nextStep(
  normalized: NormalizedError,
  dispatched: DispatchDisclosure | undefined,
  inlineCandidates: string[] | undefined,
  synopsis: string | undefined,
): string | undefined {
  const hint = normalized.hint ? oneLine(normalized.hint) : undefined;
  const parts = [
    ...(dispatched === 'unknown' ? [OBSERVE_FIRST_STEP] : []),
    ...(inlineCandidates
      ? [
          `Act on one ref with a command that takes refs, such as press: ${inlineCandidates.join('; ')}`,
        ]
      : hint
        ? [hint]
        : []),
    ...(synopsis && normalized.code === 'INVALID_ARGS' ? [`Usage: ${synopsis}`] : []),
  ];
  return parts.length > 0 ? parts.join(' ') : undefined;
}

const REASON_LIMIT = 80;

/** The typed `details.reason`, when the throw site classified the failure, as one bounded line. */
function readReason(normalized: NormalizedError): string | undefined {
  const raw = normalized.details?.reason;
  if (typeof raw !== 'string') return undefined;
  const reason = oneLine(raw);
  if (reason.length === 0) return undefined;
  return reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT)}…` : reason;
}

function formatBody(
  normalized: NormalizedError,
  options: {
    fullMessage: boolean;
    candidateViews: ErrorCandidateView[];
    showDetails?: boolean;
  },
): string[] {
  const body: string[] = [];
  if (options.fullMessage) body.push(`Message: ${normalized.message}`);
  if (normalized.cause) {
    const code = normalized.cause.code ? `${normalized.cause.code} ` : '';
    body.push(`Cause: ${code}${normalized.cause.message}`);
  }
  // Composable warnings (skipped `optional` steps, capture degradations) describe the run,
  // not this step's cause, so they ride at error level and must reach the reader of a
  // failed run too — a warning-only trace is otherwise invisible outside --json (#2560).
  for (const warning of readResponseWarnings(normalized.details)) {
    body.push(`Warning: ${collapseWarningText(warning)}`);
  }
  const candidateLines = formatErrorCandidateViews(options.candidateViews);
  if (candidateLines.length > 0) body.push(candidateLines.join('\n'));
  body.push(...formatAlertChoiceLines(normalized.details));
  const logLine = formatLogLine(normalized);
  if (logLine) body.push(logLine);
  // ADR 0012: the divergence compact report always renders; --debug's raw
  // details dump below remains the full-object view.
  const divergenceText = formatReplayDivergenceReport(normalized.details);
  if (divergenceText) body.push(divergenceText);
  if (options.showDetails && normalized.details) {
    body.push(JSON.stringify(normalized.details, null, 2));
  }
  return body;
}

/**
 * A refused alert choice names the alert and its buttons in `details`; the hint asks the reader to
 * pick a button from them, so the text body shows them as JSON and structured output do.
 */
function formatAlertChoiceLines(details: NormalizedError['details']): string[] {
  const title = details?.alertTitle;
  const buttons = details?.alertButtons;
  const labels = Array.isArray(buttons)
    ? buttons.filter((label): label is string => typeof label === 'string')
    : undefined;
  return [
    ...(typeof title === 'string' ? [`Alert: ${oneLine(title)}`] : []),
    ...(labels === undefined
      ? []
      : [
          `Buttons: ${labels.length > 0 ? labels.map((label) => JSON.stringify(label)).join(', ') : 'none enabled'}`,
        ]),
  ];
}

/**
 * #1801: `logPath` is always a path on THIS machine. A record that stayed on a remote daemon is
 * reported as unavailable, with the reason — never as a path the reader cannot open.
 */
function formatLogLine(normalized: NormalizedError): string | undefined {
  if (normalized.logPath) return `Log: ${normalized.logPath}`;
  if (normalized.logPathUnavailable) return `Log: unavailable (${normalized.logPathUnavailable})`;
  return undefined;
}

function readInlineCandidates(views: ErrorCandidateView[]): string[] | undefined {
  const [view, ...rest] = views;
  if (!view || rest.length > 0 || view.kind !== 'element-match') return undefined;
  if (view.matches < 2 || view.matches > INLINE_CANDIDATE_LIMIT) return undefined;
  if (view.candidates.length !== view.matches) return undefined;
  const lines = view.candidates.map((candidate) =>
    oneLine(pinCandidateLine(candidate, view.refsGeneration)),
  );
  // Candidates that read the same without their ref give the reader nothing to choose by, so
  // naming them as the step would invite a guess; the hint (narrow the query) stays the step.
  const descriptions = new Set(lines.map(stripCandidateRef));
  return descriptions.size === lines.length ? lines : undefined;
}

/**
 * The printed ref at the head of a candidate line, pin included; group 1 is the plain
 * body. The kernel owns this grammar (`splitRefGenerationSuffix` and `formatPinnedRef`,
 * `@agent-device/kernel/snapshot`); it is spelled here because this module sits in the
 * CLI façade's eager module closure, which the gate in
 * `scripts/__tests__/eager-closure-budgets.test.ts` holds to no growth. `error.test.ts`
 * binds the two spellings, the same way `output-common.test.ts` binds `pinnedRefText`.
 * The lookahead leaves a prefix that is not a whole token (`@e12-sales`) untouched, as
 * the owner does.
 */
export const CANDIDATE_REF_PREFIX = /^@(e\d+)(?:-s\d+)?(?=\s|$)/;

function stripCandidateRef(line: string): string {
  const matched = CANDIDATE_REF_PREFIX.exec(line);
  return matched ? line.slice(matched[0].length).trimStart() : line;
}

function oneLine(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim();
}

function withFullStop(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function formatErrorCandidateViews(views: ErrorCandidateView[]): string[] {
  return views.flatMap((view) => {
    if (view.kind === 'element-match') {
      const remaining = view.matches - view.candidates.length;
      return [
        'Candidates:',
        ...view.candidates.map(
          (candidate) => `  ${pinCandidateLine(candidate, view.refsGeneration)}`,
        ),
        ...(remaining > 0 ? [`  +${remaining} more`] : []),
      ];
    }
    return [
      'Devices:',
      ...view.devices.map((device) => `  ${device.id}  ${device.name}${bootStateMarker(device)}`),
    ];
  });
}

/**
 * The boot state a caller needs to pick one id out of a tied list, using the
 * same `booted` term the device list prints. Known states always render — a
 * tie between equally preferred devices can span booted and shut-down entries,
 * and an id chosen without the state can aim at a device that cannot answer.
 */
function bootStateMarker(device: { booted?: boolean }): string {
  if (device.booted === undefined) return '';
  return device.booted ? '  booted=true' : '  booted=false';
}

/**
 * Every candidate line this surface prints carries the stamp of the epoch the
 * caller will face: a bare line is pinned, and a line born stamped at an
 * earlier epoch is re-pinned — a stale stamp pastes into an immediate
 * superseded refusal, which is the one outcome a suggested ref must not cause.
 * A line without a leading ref is returned as is.
 */
function pinCandidateLine(candidate: string, generation: number | undefined): string {
  if (generation === undefined) return candidate;
  const matched = CANDIDATE_REF_PREFIX.exec(candidate);
  if (!matched) return candidate;
  return pinnedRefText(matched[1]!, generation) + candidate.slice(matched[0].length);
}
