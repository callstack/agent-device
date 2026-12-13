/**
 * `action-failure` reports a failed step. Target checks can stop a step before dispatch.
 * `selector-miss` means nothing matched. `identity-unverifiable` means the recorded identity
 * is unreliable or candidates remain ambiguous. `identity-mismatch` means the match differs
 * from the recorded target. It can also report a target guard or wait landmark refusal
 * returned by dispatch after resolution.
 */
export type ReplayDivergenceKind =
  | 'action-failure'
  | 'selector-miss'
  | 'identity-mismatch'
  | 'identity-unverifiable';

export type ReplayDivergenceTargetBindingKind = Exclude<ReplayDivergenceKind, 'action-failure'>;

/** Identity recorded by a `target-v1` annotation. */
export type ReplayDivergenceTargetIdentity = {
  id?: string;
  role: string;
  label?: string;
};

export type ReplayDivergenceTargetCandidate = {
  ref?: string;
  role: string;
  label?: string;
};

/**
 * After resolution, `matchCount` is the number of matches, including zero. Only a recording
 * marked unverifiable before resolution omits this field.
 */
export type ReplayDivergenceTargetBinding = {
  classification: ReplayDivergenceTargetBindingKind;
  matchCount?: number;
  recorded: ReplayDivergenceTargetIdentity;
  observed?: ReplayDivergenceTargetIdentity;
  mismatches: string[];
  candidates: ReplayDivergenceTargetCandidate[];
};

export type ReplayDivergenceStepSource = {
  path: string;
  line: number;
};

export type ReplayDivergenceStep = {
  /** 1-based executable-plan ordinal, not a source line. */
  index: number;
  source: ReplayDivergenceStepSource;
};

export type ReplayDivergenceCause = {
  code: string;
  message: string;
  hint?: string;
};

export type ReplayDivergenceScreenRef = {
  ref: string;
  role: string;
  label?: string;
};

/**
 * Discriminated per the ADR: `available` is a fresh, healthy snapshot digest
 * and the only form that issues actionable refs; `unavailable` is returned
 * when capture fails or is sparse and must never fall back to the old
 * session tree or mask the original replay cause.
 */
export type ReplayDivergenceScreen =
  | {
      state: 'available';
      refsGeneration: number;
      refs: ReplayDivergenceScreenRef[];
      truncated?: true;
    }
  | {
      state: 'unavailable';
      reason: string;
      hint?: string;
    };

/** Strongest recorded-identity component the suggestion's selector matched on. */
export type ReplayDivergenceSuggestionBasis = 'id' | 'role-label' | 'label' | 'other';

export type ReplayDivergenceSuggestion = {
  selector: string;
  basis: ReplayDivergenceSuggestionBasis;
  ref?: string;
  role?: string;
  label?: string;
};

/**
 * If `allowed`, pass the 1-based `from` to `--from`. Otherwise report `reason`. `planDigest` is
 * the SHA-256 digest of the canonical expanded plan.
 *
 * After a failure at step N, every `record-and-heal` continuation requires a new corrective
 * action recorded in the same session on the same device target. Resume at N + 1. Other hints
 * retry N. With `caution` or `manual`, use `--no-record` to fix state and retry N. If supplied,
 * `alternateFrom` continues at N + 1. For these two hints, a mid-plan continuation can skip N
 * without a recorded correction.
 *
 * If N was the final step, N + 1 completes the plan without replaying another action. This
 * requires a new corrective action recorded in the session and on the device target that
 * produced the divergence.
 *
 * `repairSessionHeld` is true while a repair transaction remains open, even if resume is blocked
 * or a continuation omits `--save-script`. The session remains available for corrections and
 * `close`. Ordinary replays omit this field.
 */
export type ReplayDivergenceResume =
  | {
      allowed: true;
      from: number;
      planDigest: string;
      alternateFrom?: number;
      repairSessionHeld?: true;
    }
  | { allowed: false; from: number; planDigest: string; reason: string; repairSessionHeld?: true };

export type ReplayDivergenceOverflow = {
  omittedBytes: number;
  artifactPath: string;
};

/**
 * Repair guidance present at every response level, including digest. The daemon defaults to
 * `manual` if it cannot establish a safer action.
 */
export type ReplayRepairHint = 'record-and-heal' | 'state-repair' | 'caution' | 'manual';

export type ReplayDivergence = {
  version: 1;
  kind: ReplayDivergenceKind;
  step: ReplayDivergenceStep;
  action: string;
  cause: ReplayDivergenceCause;
  screen: ReplayDivergenceScreen;
  suggestions: ReplayDivergenceSuggestion[];
  /** Suggestions available at default/full, independent of how many are carried at this level. */
  suggestionCount: number;
  resume: ReplayDivergenceResume;
  repairHint: ReplayRepairHint;
  overflow?: ReplayDivergenceOverflow;
  artifactUnavailable?: true;
  /** Present iff `kind` is a target-binding kind; `targetBinding.classification === kind`. */
  targetBinding?: ReplayDivergenceTargetBinding;
};
