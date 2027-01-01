import type { TargetAnnotationV1 } from '@agent-device/contracts/replay';
import { selectorContainsValue } from './index.ts';

const STRUCTURAL_ROOT_OUTPUT_KEYS = new Set([
  'action',
  'after',
  'backend',
  'before',
  'cost',
  'delayMs',
  'evidence',
  'gesture',
  'hint',
  'kind',
  'maestroFallbackReason',
  'maestroNonHittableCoordinateFallbackAllowed',
  'maestroNonHittableCoordinateFallbackUsed',
  'message',
  'platform',
  'ref',
  'referenceHeight',
  'referenceWidth',
  'refLabel',
  'requested',
  'resolution',
  'selector',
  'selectorChain',
  'settle',
  'target',
  'targetHittable',
  'targetKind',
  'text',
  'verification',
  'warning',
  'x',
  'y',
]);
const STABLE_ROOT_OUTPUT_STRING_KEYS = new Set([
  'action',
  'backend',
  'gesture',
  'kind',
  'platform',
  'ref',
  'selector',
  'targetKind',
  'verification',
]);
const STRUCTURED_OUTPUT_KEYS = new Set(['cost', 'evidence', 'resolution', 'settle', 'target']);
const STRUCTURAL_KEYS_BY_PATH = new Map<string, ReadonlySet<string>>([
  ['cost', new Set(['nodeCount', 'runnerRoundTrips', 'wallClockMs'])],
  [
    'evidence',
    new Set(['changedFromBefore', 'digest', 'foregroundApp', 'interactiveNodeCount', 'nodeCount']),
  ],
  [
    'resolution',
    new Set([
      'alternatives',
      'kind',
      'matchCount',
      'phase',
      'source',
      'tiebreak',
      'winnerDiagnostic',
    ]),
  ],
  ['resolution.alternatives', new Set(['diagnosticRef', 'label', 'role'])],
  ['resolution.winnerDiagnostic', new Set(['diagnosticRef', 'label', 'role'])],
  [
    'settle',
    new Set([
      'captures',
      'changingNodes',
      'diff',
      'hint',
      'quietMs',
      'refs',
      'refsGeneration',
      'settled',
      'tail',
      'tailTruncated',
      'timeoutMs',
      'waitedMs',
    ]),
  ],
  ['settle.changingNodes', new Set(['label'])],
  ['settle.diff', new Set(['lines', 'summary', 'truncated'])],
  ['settle.diff.lines', new Set(['kind', 'ref', 'text'])],
  ['settle.diff.summary', new Set(['additions', 'removals', 'unchanged'])],
  ['settle.refs', new Set(['ref'])],
  ['settle.tail', new Set(['label', 'ref', 'role'])],
  ['target', new Set(['className', 'packageName', 'rect', 'resourceId'])],
  ['target.rect', new Set(['height', 'width', 'x', 'y'])],
]);
const STABLE_STRUCTURAL_STRING_PATHS = new Set([
  'evidence.digest',
  'evidence.foregroundApp',
  'resolution.alternatives.diagnosticRef',
  'resolution.alternatives.role',
  'resolution.kind',
  'resolution.phase',
  'resolution.source',
  'resolution.tiebreak',
  'resolution.winnerDiagnostic.diagnosticRef',
  'resolution.winnerDiagnostic.role',
  'settle.diff.lines.kind',
  'settle.diff.lines.ref',
  'settle.refs.ref',
  'settle.tail.ref',
  'settle.tail.role',
  'target.className',
]);

/**
 * Parameterize only fields whose contract says they carry the fill value.
 * Stable identity/provenance strings stay byte-for-byte unchanged. Untrusted
 * backend extras and nested settle output keys and values are scrubbed
 * recursively; a derived selector candidate is dropped only when a parsed
 * text/label/value term semantically contains the supplied literal. Repeated
 * application preserves placeholders already inserted by an earlier response
 * boundary.
 */
export function parameterizeRecordedFillPayload<
  TPayload extends Record<string, unknown> | undefined,
>(payload: TPayload, literal: string, placeholder: string): TPayload {
  if (!payload) return payload;
  const selectorChain = readStringArray(payload.selectorChain);
  const carries = (candidate: string) => selectorCandidateCarriesFillValue(candidate, literal);
  return {
    ...parameterizeBackendOutput(
      payload,
      (value) => parameterizeSensitiveString(value, literal, placeholder),
      carries,
    ),
    ...(typeof payload.text === 'string' ? { text: placeholder } : {}),
    ...(selectorChain
      ? { selectorChain: selectorChain.filter((candidate) => !carries(candidate)) }
      : {}),
  } as TPayload;
}

/**
 * #1398: content-aware echo redaction for a LATER, unrelated action's own
 * recorded result payload, against every literal registered so far in the
 * recording session. Unlike `parameterizeRecordedFillPayload`, this never
 * force-replaces a field just because it holds a string — that shortcut is
 * only valid for a fill's OWN semantic `text` field, which by construction
 * equals the literal. Here every literal belongs to a DIFFERENT, earlier
 * action, so every string field must be checked for actually containing one
 * before anything is rewritten. Delegates to `parameterizeAgainstLiteralMap`
 * for the actual substitution, so redacting one literal can never corrupt a
 * placeholder another literal (or an earlier stage) already inserted.
 * `insertedPlaceholders` holds each placeholder this pass wrote in place of a
 * literal in a value; a key rewrite and a placeholder the payload already
 * carried are not counted.
 */
export function parameterizeRecordedResultEcho<
  TPayload extends Record<string, unknown> | undefined,
>(
  payload: TPayload,
  literals: ReadonlyMap<string, string>,
): { payload: TPayload; insertedPlaceholders: ReadonlySet<string> } {
  const insertedPlaceholders = new Set<string>();
  if (!payload) return { payload, insertedPlaceholders };
  const pairs = sortedLiteralPairs(literals);
  const redacted = parameterizeBackendOutput(
    payload,
    // Only a value rewrite makes its placeholder live: a key-only match must not stop the writer
    // from escaping a user-typed `${NAME}` elsewhere in the action.
    (value, position) =>
      parameterizeAgainstLiteralMap(
        value,
        pairs,
        position === 'value' ? insertedPlaceholders : undefined,
      ),
    (candidate) => selectorCandidateCarriesAnyLiteral(candidate, literals),
  ) as TPayload;
  return { payload: redacted, insertedPlaceholders };
}

/**
 * #1398: content-aware label redaction for a LATER, unrelated action's own
 * identity evidence, against every literal registered so far in the
 * recording session. Unlike `parameterizeRecordedFillTargetEvidence` (which
 * matches only an EXACT value-bearing label, correct for the originating
 * fill's own field), a cross-step echo is typically a label that CONTAINS a
 * literal inside app-authored surrounding text — a search result, a
 * confirmation banner, a destination landmark ("Welcome, <value>") — so this
 * does a substring-aware replacement, exactly like the result-payload echo
 * scrub above, over `label`/`ancestry[].label`/`scrollRegion.label` only.
 */
export function parameterizeTargetEvidenceEcho(
  evidence: TargetAnnotationV1,
  literals: ReadonlyMap<string, string>,
): TargetAnnotationV1;
export function parameterizeTargetEvidenceEcho(
  evidence: TargetAnnotationV1 | undefined,
  literals: ReadonlyMap<string, string>,
): TargetAnnotationV1 | undefined;
export function parameterizeTargetEvidenceEcho(
  evidence: TargetAnnotationV1 | undefined,
  literals: ReadonlyMap<string, string>,
): TargetAnnotationV1 | undefined {
  if (!evidence) return evidence;
  const pairs = sortedLiteralPairs(literals);
  return {
    ...evidence,
    ...(evidence.label !== undefined
      ? { label: parameterizeAgainstLiteralMap(evidence.label, pairs) }
      : {}),
    ancestry: evidence.ancestry.map((entry) => ({
      ...entry,
      ...(entry.label !== undefined
        ? { label: parameterizeAgainstLiteralMap(entry.label, pairs) }
        : {}),
    })),
    ...(evidence.scrollRegion
      ? {
          scrollRegion: {
            ...evidence.scrollRegion,
            ...(evidence.scrollRegion.label !== undefined
              ? { label: parameterizeAgainstLiteralMap(evidence.scrollRegion.label, pairs) }
              : {}),
          },
        }
      : {}),
  };
}

/** Whether any label tier of the evidence carries any registered literal as a substring. */
export function targetEvidenceCarriesAnyLiteral(
  evidence: TargetAnnotationV1,
  literals: ReadonlyMap<string, string>,
): boolean {
  if (evidence.label !== undefined && labelCarriesAnyLiteral(evidence.label, literals)) {
    return true;
  }
  if (
    evidence.ancestry.some((entry) => entry.label && labelCarriesAnyLiteral(entry.label, literals))
  ) {
    return true;
  }
  if (
    evidence.scrollRegion?.label &&
    labelCarriesAnyLiteral(evidence.scrollRegion.label, literals)
  ) {
    return true;
  }
  return false;
}

function labelCarriesAnyLiteral(value: string, literals: ReadonlyMap<string, string>): boolean {
  for (const literal of literals.keys()) {
    if (value.includes(literal)) return true;
  }
  return false;
}

function selectorCandidateCarriesAnyLiteral(
  candidate: string,
  literals: ReadonlyMap<string, string>,
): boolean {
  for (const literal of literals.keys()) {
    if (selectorCandidateCarriesFillValue(candidate, literal)) return true;
  }
  return false;
}

/** Parameterize exact accessibility labels without rewriting identity fragments. */
export function parameterizeRecordedFillTargetEvidence(
  evidence: TargetAnnotationV1,
  literal: string,
  placeholder: string,
): TargetAnnotationV1;
export function parameterizeRecordedFillTargetEvidence(
  evidence: TargetAnnotationV1 | undefined,
  literal: string,
  placeholder: string,
): TargetAnnotationV1 | undefined;
export function parameterizeRecordedFillTargetEvidence(
  evidence: TargetAnnotationV1 | undefined,
  literal: string,
  placeholder: string,
): TargetAnnotationV1 | undefined {
  if (!evidence) return evidence;
  // An empty literal (#2063) would equate every EMPTY label with the fill value; an empty
  // label is not an echo of anything, so the evidence stays untouched.
  if (!literal) return evidence;
  return {
    ...evidence,
    ...(evidence.label === literal ? { label: placeholder } : {}),
    ancestry: evidence.ancestry.map((entry) => ({
      ...entry,
      ...(entry.label === literal ? { label: placeholder } : {}),
    })),
    ...(evidence.scrollRegion
      ? {
          scrollRegion: {
            ...evidence.scrollRegion,
            ...(evidence.scrollRegion.label === literal ? { label: placeholder } : {}),
          },
        }
      : {}),
  };
}

function selectorCandidateCarriesFillValue(candidate: string, literal: string): boolean {
  return selectorContainsValue(candidate, literal);
}

/** A leaf string rewrite rule injected into the shared structural walk below. */
/** `position` tells an object key apart from a value, so a caller can treat key rewrites differently. */
type LeafTransform = (value: string, position: 'key' | 'value') => string;
/** Whether a selector-chain candidate carries whatever this call's leaf transform redacts. */
type CarriesSensitiveValue = (candidate: string) => boolean;

function parameterizeBackendOutput(
  value: Record<string, unknown>,
  transform: LeafTransform,
  carries: CarriesSensitiveValue,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      const outputKey = STRUCTURAL_ROOT_OUTPUT_KEYS.has(key) ? key : transform(key, 'key');
      return [outputKey, parameterizeRootOutputValue(entry, key, transform, carries)];
    }),
  );
}

function parameterizeRootOutputValue(
  value: unknown,
  key: string,
  transform: LeafTransform,
  carries: CarriesSensitiveValue,
): unknown {
  if (typeof value === 'string') {
    if (STABLE_ROOT_OUTPUT_STRING_KEYS.has(key)) return value;
  }
  if (key === 'selectorChain' && isStringArray(value)) {
    return filterSensitiveSelectorCandidates(value, carries);
  }
  return parameterizeBackendOutputValue(
    value,
    transform,
    carries,
    STRUCTURED_OUTPUT_KEYS.has(key) ? key : undefined,
  );
}

function parameterizeBackendOutputValue(
  value: unknown,
  transform: LeafTransform,
  carries: CarriesSensitiveValue,
  structuralPath: string | undefined,
): unknown {
  if (typeof value === 'string') {
    if (structuralPath && STABLE_STRUCTURAL_STRING_PATHS.has(structuralPath)) return value;
    return transform(value, 'value');
  }
  if (Array.isArray(value)) {
    return value.map((entry) =>
      parameterizeBackendOutputValue(entry, transform, carries, structuralPath),
    );
  }
  if (!value || typeof value !== 'object') return value;
  const structuralKeys = structuralPath ? STRUCTURAL_KEYS_BY_PATH.get(structuralPath) : undefined;
  return Object.fromEntries(
    Object.entries(value).map(([nestedKey, entry]) => {
      const isStructural = structuralKeys?.has(nestedKey) === true;
      const outputKey = isStructural ? nestedKey : transform(nestedKey, 'key');
      return [
        outputKey,
        parameterizeBackendOutputValue(
          entry,
          transform,
          carries,
          isStructural ? `${structuralPath}.${nestedKey}` : undefined,
        ),
      ];
    }),
  );
}

function filterSensitiveSelectorCandidates(
  value: string[],
  carries: CarriesSensitiveValue,
): string[] {
  return value.filter((candidate) => !carries(candidate));
}

export function parameterizeSensitiveString(
  value: string,
  literal: string,
  placeholder: string,
): string {
  // The empty literal (`fill <target> "" --record-as VAR`, #2063) matches inside every string:
  // it reveals nothing if echoed, so it redacts nothing. Only the fill's own semantic `text`
  // field is force-parameterized, by `parameterizeRecordedFillPayload`, not here.
  if (!literal) return value;

  const unparameterizedSegments = placeholder ? value.split(placeholder) : [value];
  if (unparameterizedSegments.every((segment) => !segment.includes(literal))) {
    return collapseIfLiteralRemains(value, literal, placeholder);
  }

  // Replacing whitespace inline would make every ordinary separator look like
  // authored secret data. Collapse the whole untrusted string/key instead.
  if (!literal.trim()) return placeholder;

  return collapseIfLiteralRemains(
    unparameterizedSegments
      .map((segment) => segment.replaceAll(literal, placeholder))
      .join(placeholder),
    literal,
    placeholder,
  );
}

/**
 * The output never carries the literal outside a placeholder. A literal that contains the
 * placeholder (`abc[REDACTED]xyz`, or `${VAR}` inside a `--record-as VAR` value) or crosses one
 * spans the segments split on it, so the segment-wise replace above leaves it whole; the whole
 * string collapses to the placeholder instead. A literal found only inside placeholders (`$` in
 * `${DOLLAR}`) reveals nothing and stays.
 */
function collapseIfLiteralRemains(value: string, literal: string, placeholder: string): string {
  const placeholderStarts: number[] = [];
  if (placeholder) {
    for (
      let at = value.indexOf(placeholder);
      at !== -1;
      at = value.indexOf(placeholder, at + placeholder.length)
    ) {
      placeholderStarts.push(at);
    }
  }
  // Placeholders do not overlap, so the first one ending at or after an occurrence of the
  // literal is the only one that can cover it, and that index only moves forward.
  let next = 0;
  for (let at = value.indexOf(literal); at !== -1; at = value.indexOf(literal, at + 1)) {
    while (
      next < placeholderStarts.length &&
      placeholderStarts[next]! + placeholder.length < at + literal.length
    ) {
      next += 1;
    }
    if (next === placeholderStarts.length || placeholderStarts[next]! > at) return placeholder;
  }
  return value;
}

/**
 * Mirrors the `${VAR}` grammar `@agent-device/ad-script`'s `REPLAY_VAR_KEY_RE`
 * and recorded-input placeholder define.
 * The sticky (`y`) flag makes `exec` match only starting exactly at
 * `lastIndex` (never scanning ahead to find a later match), so the scan below
 * can test one position at a time without slicing a fresh substring per
 * character — an O(n) scan stays O(n), not O(n^2).
 */
const PLACEHOLDER_TOKEN_START_RE = /\$\{[A-Z_][A-Z0-9_]*\}/y;

/**
 * Sorts the session's literal registry longest-literal-first exactly once,
 * so a registered value that is a substring of another registered value (a
 * username that is a prefix of a password, say) is never partially consumed
 * by the shorter pair. Callers that walk many string leaves (the payload and
 * target-evidence echo scrubs below) sort once and thread the result down,
 * rather than re-sorting the same small map on every leaf.
 */
function sortedLiteralPairs(
  literals: ReadonlyMap<string, string>,
): readonly (readonly [string, string])[] {
  return [...literals].sort(([a], [b]) => b.length - a.length);
}

/**
 * #1398: the placeholder-safe multi-literal redaction primitive. A single
 * left-to-right pass — not N sequential full-string passes over the same
 * value. Sequential per-pair passes can corrupt an EARLIER pair's
 * just-inserted placeholder when a LATER pair's literal happens to be a
 * substring of it: register `somethinglong -> ${ABC}`, then `ABC -> ${OTHER}`,
 * and a naive second pass over a value already rewritten to `${ABC}` matches
 * "ABC" *inside* that placeholder token, producing the corrupted
 * `${${OTHER}}`. This never re-scans text it has already emitted in THIS
 * call — `index` only ever advances forward through the source `value`, so a
 * placeholder just appended to `result` is never fed back through the match
 * loop.
 *
 * A registered literal is matched BEFORE checking whether an existing
 * placeholder token starts here, so a literal whose own text happens to look
 * like `${SOMETHING}` (an edge case, but a real typed value can be shaped
 * like that) is still redacted correctly. The placeholder-token check exists
 * for the OTHER direction: text already rewritten to `${VAR}` by an earlier
 * stage (the fill's own single-pair boundary, or the parser's own replay
 * source) before this pass ever ran, where no current literal matches at
 * that position — that existing token is left untouched rather than
 * partially matched.
 *
 * `pairs` must already be sorted longest-literal-first (`sortedLiteralPairs`)
 * — this is the hot leaf-level primitive, invoked once per string field
 * during a payload/evidence walk, so the sort happens once at the caller
 * rather than being repeated on every leaf. When given, `inserted` receives
 * each placeholder the pass writes in place of a literal.
 */
function parameterizeAgainstLiteralMap(
  value: string,
  pairs: readonly (readonly [string, string])[],
  inserted?: Set<string>,
): string {
  if (!value || pairs.length === 0) return value;

  let result = '';
  let index = 0;
  scan: while (index < value.length) {
    for (const [literal, placeholder] of pairs) {
      if (value.startsWith(literal, index)) {
        result += placeholder;
        inserted?.add(placeholder);
        index += literal.length;
        continue scan;
      }
    }
    if (value[index] === '$') {
      PLACEHOLDER_TOKEN_START_RE.lastIndex = index;
      const existingPlaceholder = PLACEHOLDER_TOKEN_START_RE.exec(value);
      if (existingPlaceholder) {
        result += existingPlaceholder[0];
        index += existingPlaceholder[0].length;
        continue;
      }
    }
    result += value[index];
    index += 1;
  }
  return result;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function readStringArray(value: unknown): string[] | undefined {
  return isStringArray(value) ? value : undefined;
}

// A sensitive fill's literal is redacted by exact match, but a backend also reads the field back,
// and the field may hold a reformatted or partly dropped form of it. The owner that knows the fill
// is sensitive replaces every read-back value outright instead of matching altered forms.
type ReadBackRecord = Record<string, unknown>;

/** The fields `FillUnconfirmedVerification` carries as text. A null read-back reveals nothing. */
const UNCONFIRMED_READ_BACK_FIELDS = ['requested', 'before', 'after'] as const;

/** The text fields of an Android fill failure's `details`, and of its two observed input nodes. */
const FAILURE_READ_BACK_FIELDS = ['expected', 'actual'] as const;
const FAILURE_INPUT_NODE_FIELDS = ['targetInput', 'actualInput'] as const;
/** The text fields of an iOS replacement `TEXT_ENTRY_MISMATCH` failure's `details`. */
const RUNNER_MISMATCH_READ_BACK_FIELDS = ['expected', 'actual', 'before'] as const;

/**
 * Replaces the text a sensitive fill's response read back from the field: the unconfirmed
 * evidence, and the diff lines, tail labels, and changingNodes labels of a `--settle` observation.
 * Refs, counts and summaries stay. This runs before literal parameterization, so a short literal
 * cannot rewrite the `verification` discriminator this checks.
 */
export function redactFillReadBack<TPayload extends ReadBackRecord | undefined>(
  payload: TPayload,
  placeholder: string,
): TPayload {
  if (!payload) return payload;
  const unconfirmed =
    payload.verification === 'unconfirmed'
      ? placeholderFields(payload, UNCONFIRMED_READ_BACK_FIELDS, placeholder)
      : {};
  return {
    ...payload,
    ...unconfirmed,
    ...(isRecord(payload.settle)
      ? { settle: redactSettleReadBack(payload.settle, placeholder) }
      : {}),
  };
}

function redactSettleReadBack(settle: ReadBackRecord, placeholder: string): ReadBackRecord {
  const { diff, tail, changingNodes } = settle;
  return {
    ...settle,
    ...(isRecord(diff) && Array.isArray(diff.lines)
      ? {
          diff: {
            ...diff,
            lines: diff.lines.map((line) => redactTextField(line, 'text', placeholder)),
          },
        }
      : {}),
    ...(Array.isArray(tail)
      ? { tail: tail.map((entry) => redactTextField(entry, 'label', placeholder)) }
      : {}),
    ...(Array.isArray(changingNodes)
      ? {
          changingNodes: changingNodes.map((entry) => redactTextField(entry, 'label', placeholder)),
        }
      : {}),
  };
}

function redactTextField(entry: unknown, field: string, placeholder: string): unknown {
  return isRecord(entry) ? { ...entry, ...placeholderFields(entry, [field], placeholder) } : entry;
}

/**
 * A backend fill failure carries read-back text when typed by Android `failureReason` or by iOS
 * `runnerErrorCode: 'TEXT_ENTRY_MISMATCH'`.
 */
export function redactFillFailureReadBack(details: unknown, placeholder: string): unknown {
  if (!isRecord(details)) return details;
  if (typeof details.failureReason === 'string') {
    const nodes = Object.fromEntries(
      FAILURE_INPUT_NODE_FIELDS.flatMap((field) => {
        const node = details[field];
        return isRecord(node)
          ? [[field, { ...node, ...placeholderFields(node, ['text'], placeholder) }]]
          : [];
      }),
    );
    return {
      ...details,
      ...placeholderFields(details, FAILURE_READ_BACK_FIELDS, placeholder),
      ...nodes,
    };
  }
  if (details.runnerErrorCode === 'TEXT_ENTRY_MISMATCH') {
    const runner = isRecord(details.runner) ? details.runner : undefined;
    const runnerError = runner && isRecord(runner.error) ? runner.error : undefined;
    return {
      ...details,
      ...placeholderFields(details, RUNNER_MISMATCH_READ_BACK_FIELDS, placeholder),
      ...(runner && runnerError
        ? {
            runner: {
              ...runner,
              error: {
                ...runnerError,
                ...placeholderFields(runnerError, RUNNER_MISMATCH_READ_BACK_FIELDS, placeholder),
              },
            },
          }
        : {}),
    };
  }
  return details;
}

function placeholderFields(
  record: ReadBackRecord,
  fields: readonly string[],
  placeholder: string,
): ReadBackRecord {
  return Object.fromEntries(
    fields
      .filter((field) => typeof record[field] === 'string')
      .map((field) => [field, placeholder]),
  );
}

function isRecord(value: unknown): value is ReadBackRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
