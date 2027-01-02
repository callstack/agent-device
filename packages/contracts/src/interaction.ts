import type {
  IosTargetActivation,
  PresentedSurface,
  Point,
  RawSnapshotNode,
  SnapshotKeyboardBandFact,
  SnapshotNode,
  SnapshotPresentation,
} from '@agent-device/kernel/snapshot';
import type { ResponseCoordinates, ResponseCost } from '@agent-device/kernel/contracts';
import type { ClickButton, TOUCH_WARNING_REASONS } from './click-button.ts';
import type { FillTargetIdentityEvidence, FillUnconfirmedVerification } from './fill-evidence.ts';
import type { PostGestureOutcome } from './snapshot-model.ts';

export type InteractionSelectorTarget = {
  kind: 'selector';
  selector: string;
};

export type InteractionRefTarget = {
  kind: 'ref';
  ref: string;
  fallbackLabel?: string;
};

export type InteractionElementTarget = InteractionSelectorTarget | InteractionRefTarget;

export type InteractionPointTarget = {
  kind: 'point';
  x: number;
  y: number;
};

export type InteractionRequestTarget = InteractionElementTarget | InteractionPointTarget;

export type ResolvedTarget =
  | {
      kind: 'selector';
      selector: string;
    }
  | {
      kind: 'ref';
      ref: string;
    };

/** Criterion that separated the winning selector match from the closest alternative. */
export type DisambiguationTiebreak =
  | 'visible'
  | 'deepest'
  | 'smallest-area'
  | 'structural-equivalence';

/**
 * A disambiguation winner or losing alternative. `diagnosticRef` is an opaque,
 * non-`@` token — never a snapshot ref, never issued via `refsGeneration`,
 * never pinnable or usable as an `@ref` target. Strings are UTF-8 truncated
 * to 256 bytes.
 */
export type ResolutionDiagnosticEntry = {
  diagnosticRef: string;
  role?: string;
  label?: string;
};

/**
 * How an action resolved its target, including each drag endpoint. Diagnostic refs cannot be
 * pinned. `direct-ios` with `not-observed` means XCTest used no daemon tree. `ref` with
 * `label-fallback` means preflight recovered a stale ref by the first label match. Native dispatch
 * still uses the original ref. `alternatives` lists up to five other candidates.
 */
export type ResolutionDisclosure =
  | { source: 'runtime'; phase: 'pre-action'; kind: 'unique' }
  | {
      source: 'runtime';
      phase: 'pre-action';
      kind: 'disambiguated';
      matchCount: number;
      winnerDiagnostic: ResolutionDiagnosticEntry;
      tiebreak: DisambiguationTiebreak;
      alternatives: ResolutionDiagnosticEntry[];
    }
  | { source: 'ref'; phase: 'pre-action'; kind: 'exact' }
  | { source: 'ref'; phase: 'pre-action'; kind: 'label-fallback' }
  | { source: 'direct-ios'; kind: 'not-observed' };

/**
 * #1280 (ADR 0012 decision 3 amendment): recording-only side channel — the
 * labeled descendant an identity-empty press container was retargeted to.
 * Consumed exclusively at the recording boundary
 * (`interaction-touch-response.ts`): the recorded action entry and its
 * `target-v1` evidence key off this node/chain/ref-label, while every
 * response payload keeps describing the dispatched container. Never
 * serialized into a response.
 */
export type RecordingTargetOverride = {
  node: SnapshotNode;
  selectorChain: string[];
  refLabel?: string;
};

/**
 * #1654: a target its CALLER already resolved, against a tree the caller
 * captured itself, handed to the interaction leaf so the leaf does not resolve
 * the same `@ref` a second time.
 *
 * The sole producer is a mutating `find` (`packages/daemon/src/execution/interaction/internal/find.ts`): it
 * captures, matches by locator, promotes to a hittable ancestor, and mints
 * `@eN` off the node it chose — then re-enters the interaction leaf. Without
 * this channel the leaf repeated an in-memory `@eN` lookup after find had
 * already selected the node. No reachable production path is currently known
 * to advance the tree in that interval; this type removes the duplicate lookup
 * structurally and keeps the selected ref/node/tree provenance together.
 *
 * What this does NOT skip: the shared guards. Occlusion, hittable-ancestor
 * promotion, and the off-screen check still run, on this node, at the same
 * symbols the ADR 0011 `runtime-ref` cells name — the pre-resolution replaces
 * the LOOKUP, not the guarantees.
 *
 * In-process only, like `RecordingTargetOverride` above: it travels on the
 * daemon-only `internal` request channel (`toDaemonRequest` never copies that
 * off the wire), carries live node references, and is never serialized into a
 * response.
 */
export type PreresolvedInteractionTarget = {
  /** The ref minted for `node`; the consumer validates it against the positional target. */
  ref: string;
  /** The node the caller resolved, after the caller's own promotion. */
  node: SnapshotNode;
  /**
   * The tree `node` came from, minted by `surfaceScopedNodes` from the caller's capture. The guards
   * read its siblings for occlusion/viewport, and the adopting leaf's post-action baseline is this
   * value as-is, so the surface (#2438) and presentation (#3565) facts travel with the nodes.
   */
  tree: SurfaceScopedNodes;
  /**
   * The keyboard band the capture of `tree` measured, carried so the adopting consumer's keyboard
   * guard reads the same band the tree was captured with instead of re-deriving one (#2660).
   */
  keyboard?: SnapshotKeyboardBandFact;
};

/**
 * One side of a post-action comparison: the nodes, and the SURFACE the capture they came from
 * described (#2438: the bundle id of an in-place iOS system surface such as a web sign-in sheet,
 * absent for ordinary app content).
 *
 * One value, never two channels: a capture of the sheet and a capture of the app describe
 * different surfaces, so a `--verify` digest comparison or a `--settle` diff across that boundary
 * is not about one presentation. Every boundary that carries a baseline carries this type, so
 * nodes cannot arrive without the surface they describe.
 */
export type SurfaceScopedNodes = {
  nodes: SnapshotNode[];
  /** Bundle id of the in-place iOS system surface; absent for ordinary app content. */
  surfaceBundleId?: string;
  /**
   * Whether the producer that captured these nodes read a modal presentation over the app (#3565).
   * The settle baseline is carried in this type, so the fact has to travel with the nodes: a consumer
   * that arms #1831's dismissal confirmation reads it here instead of guessing from the tree.
   * Absent means the capture's producer published no fact.
   */
  presentedSurface?: PresentedSurface;
  /**
   * The presentation the capture read (`-i`, `-s`, `-d`, `--raw`, `--actions`). A post-action read
   * captures in it, so the diff compares one view (#4486). Absent means the default full tree.
   */
  presentation?: SnapshotPresentation;
};

/** Which tree a resolved `@ref`'s node was read from (ADR 0014, "Mutation admission and read behavior"). */
export type RefObservationSource = 'observation' | 'authorized-frame';

export type ResolvedInteractionTarget =
  | {
      kind: 'point';
      point: Point;
      preAction?: SurfaceScopedNodes;
    }
  | {
      kind: 'ref';
      point?: Point;
      target: Extract<ResolvedTarget, { kind: 'ref' }>;
      node?: SnapshotNode;
      selectorChain?: string[];
      refLabel?: string;
      targetHittable?: boolean;
      hint?: string;
      warningReason?: TouchWarningReason;
      resolution?: ResolutionDisclosure;
      recordingTarget?: RecordingTargetOverride;
      preAction?: SurfaceScopedNodes;
      /**
       * ADR 0014, "Mutation admission and read behavior": the source tree of the dispatched node, reported by the
       * reconciliation that chose it. `'observation'` means the session's newest capture, so the
       * node's rect is a position that capture measured; `'authorized-frame'` means the older tree
       * the ref was authorized against, whose rect says nothing about where the target sits now.
       * Reported rather than re-derived downstream from node or rect identity, so no caller can
       * disagree with the rule after the rule has decided. Absent on a node a caller carried in
       * (#1654), which no reconciliation chose.
       */
      adoptedFrom?: RefObservationSource;
      /** Private complete capture that issued the ref, not a later observation. */
      completeTree?: readonly RawSnapshotNode[];
    }
  | {
      kind: 'selector';
      point: Point;
      target: Extract<ResolvedTarget, { kind: 'selector' }>;
      node: SnapshotNode;
      selectorChain: string[];
      refLabel?: string;
      targetHittable?: boolean;
      hint?: string;
      warningReason?: TouchWarningReason;
      resolution?: ResolutionDisclosure;
      recordingTarget?: RecordingTargetOverride;
      preAction?: SurfaceScopedNodes;
    };

/**
 * A system sheet appeared over the iOS app or disappeared. `from` and `to` name the host bundle or
 * `APP_SURFACE` for the app. Verification reports a surface change without comparing digests.
 * Settling omits the diff and its refs.
 */
export type PostActionSurfaceChange = {
  from: string;
  to: string;
  /** The one agent-facing sentence for this transition (`@agent-device/contracts/ios-system-surface`). */
  disclosure: string;
};

/**
 * `--verify` captures once after a mutation using the same view as before, interactive by default.
 * `changedFromBefore` reports a surface transition. On the same surface it compares the digest,
 * control states (checked, selected, enabled) and values outside text fields. The digest covers
 * only node types, labels and identifiers, so it can stay equal when a control changes.
 * Without a baseline the field is omitted. A value of `false` means no change was observed.
 */
export type InteractionEvidence = {
  foregroundApp?: string;
  nodeCount: number;
  interactiveNodeCount: number;
  digest: string;
  changedFromBefore?: boolean;
  surfaceChange?: PostActionSurfaceChange;
};

export type SettleDiffLine = {
  kind: 'added' | 'removed';
  text: string;
  /**
   * Plain ref body (`e12`) for ADDED lines: minted from the settled tree that
   * became the stored session snapshot, so it is immediately actionable and
   * lets the MCP layer pin it at `refsGeneration`. Removed lines never carry
   * one — their refs name nodes of the replaced tree.
   */
  ref?: string;
};

/**
 * One still-present, actionable element on the settled tree, surfaced by the
 * unchanged-interactive tail (see `SettleObservation.tail`).
 */
export type SettleTailEntry = {
  ref: string;
  role: string;
  label?: string;
};

/**
 * One node that kept changing across captures when `--settle` or `wait stable` ended without a
 * stable screen.
 */
export type SettleChangingNode = {
  label: string;
};

/**
 * Opt-in (`--settle`, #1101) post-action settled observation for mutating
 * interaction commands. After the action, the daemon re-captures the
 * interactive tree with `wait stable`'s quiet-window semantics and returns the
 * DIFF against the pre-action tree in the same response, collapsing the
 * dominant interact → observe round-trip pair into one.
 *
 * Best-effort by contract: settling never fails the action. `settled: false`
 * means the quiet window was never reached inside the budget (carousel/ticker/
 * animation) or a capture stalled; no diff/refs are issued because the
 * observation is advisory. `hint` tells callers how to observe explicitly.
 *
 * Token budget: `diff.lines` carries only added/removed display lines (the
 * unchanged bulk rides as `diff.summary.unchanged`), bounded by the daemon; a
 * full tree per interaction would invert the snapshot token-budget principle.
 */
/** Tuning for the settle wait; defaults live with the loop (stable-capture.ts). */
export type SettleParams = {
  quietMs?: number;
  timeoutMs?: number;
};

/**
 * The find read-action result, consumed verbatim on both sides of the
 * daemon/engine boundary (R2: the shape lives below both zones — a daemon-side
 * structural twin drifted into an identical clone before it moved here).
 */
export type FindReadResult =
  | { kind: 'found'; found: true; waitedMs?: number }
  | { kind: 'text'; ref?: string; text: string; node: SnapshotNode }
  | { kind: 'attrs'; ref?: string; node: SnapshotNode }
  /** #1625: the read-only inspection surface — every match, never a tap. */
  | { kind: 'list'; matches: Array<{ ref?: string; node: SnapshotNode }> };

export type SettleObservation = {
  settled: boolean;
  waitedMs: number;
  captures: number;
  quietMs: number;
  timeoutMs: number;
  /**
   * Generation of the stored settled snapshot. Use it to pin refs on added lines when `diff` is
   * present.
   */
  refsGeneration?: number;
  /**
   * Digest response view only: capped added-line refs preserved without the
   * verbose diff line text, so MCP can still pin refs when `diff.lines` is
   * intentionally omitted.
   */
  refs?: Array<{ ref: string }>;
  /**
   * The action replaced the observed surface. Use `hint` for the next step. There is no comparable
   * `diff` or new set of diff refs.
   */
  surfaceChange?: PostActionSurfaceChange;
  /**
   * Present only for `settled: true` observations that stored the settled tree, and never across a
   * `surfaceChange` — a diff describes change WITHIN one surface.
   */
  diff?: {
    summary: { additions: number; removals: number; unchanged: number };
    lines: SettleDiffLine[];
    /** Present (true) when lines were capped to the response bound. */
    truncated?: boolean;
  };
  /**
   * Uncovered interactive targets that remained on screen. Included only when the diff offers no
   * new target, such as after a modal closes. Keyboard chrome and a node at the action point
   * describing itself again do not count as new targets. The list excludes app, window and
   * keyboard chrome and refs already on added lines. Check `tailTruncated` for omitted entries.
   */
  tail?: SettleTailEntry[];
  tailTruncated?: true;
  /**
   * Nodes that kept changing across captures when `settled` is `false` (capped to 5).
   */
  changingNodes?: SettleChangingNode[];
  hint?: string;
};

/** Why a delivered touch may have had no effect. `warning` or `hint` says what to do about it. */
export type TouchWarningReason = (typeof TOUCH_WARNING_REASONS)[number];

/**
 * Press, click, fill, and long press identify the target with `targetKind` and the corresponding
 * `ref`, `selector`, `x`, or `y` fields.
 */
type TouchResponseDataBase = {
  message?: string;
  warning?: string;
  warningReason?: TouchWarningReason;
  x?: number;
  y?: number;
  referenceWidth?: number;
  referenceHeight?: number;
  evidence?: InteractionEvidence;
  settle?: SettleObservation;
  resolution?: ResolutionDisclosure;
  cost?: ResponseCost;
  /** The unit of the geometry above, present when the request asked for `coordinateUnit: 'dp'`. */
  coordinates?: ResponseCoordinates;
  /** Direct iOS Maestro coordinate-fallback signals. */
  maestroNonHittableCoordinateFallbackAllowed?: boolean;
  maestroNonHittableCoordinateFallbackUsed?: boolean;
  maestroFallbackReason?: 'non-hittable-coordinate';
};

type TouchResponsePoint = TouchResponseDataBase & {
  targetKind: 'point';
  x: number;
  y: number;
};

type TouchResponseRef = TouchResponseDataBase & {
  targetKind: 'ref';
  ref: string;
  refLabel?: string;
  selectorChain?: string[];
  targetHittable?: boolean;
  hint?: string;
};

type TouchResponseSelector = TouchResponseDataBase & {
  targetKind: 'selector';
  selector: string;
  selectorChain?: string[];
  refLabel?: string;
  targetHittable?: boolean;
  hint?: string;
};

type TouchPressExtras = {
  button?: ClickButton;
  count?: number;
  intervalMs?: number;
  holdMs?: number;
  jitterPx?: number;
  doubleTap?: boolean;
};

export type PressCommandResponseData =
  | (TouchResponsePoint & TouchPressExtras)
  | (TouchResponseRef & TouchPressExtras)
  | (TouchResponseSelector & TouchPressExtras);

export type ClickCommandResponseData = PressCommandResponseData;

type TouchFillExtras = {
  text: string;
  delayMs?: number;
} & FillTargetIdentityEvidence &
  (
    | {
        verification?: never;
        requested?: never;
        before?: never;
        after?: never;
        target?: never;
      }
    | FillUnconfirmedVerification
  );

export type FillCommandResponseData =
  | (TouchResponsePoint & TouchFillExtras)
  | (TouchResponseRef & TouchFillExtras)
  | (TouchResponseSelector & TouchFillExtras);

type TouchLongPressExtras = {
  durationMs?: number;
  gesture: 'longpress';
};

export type LongPressCommandResponseData =
  | (TouchResponsePoint & TouchLongPressExtras)
  | (TouchResponseRef & TouchLongPressExtras)
  | (TouchResponseSelector & TouchLongPressExtras);

type TouchHoverExtras = {
  gesture: 'hover';
};

export type HoverCommandResponseData =
  | (TouchResponsePoint & TouchHoverExtras)
  | (TouchResponseRef & TouchHoverExtras)
  | (TouchResponseSelector & TouchHoverExtras);

/**
 * What a multi-ref press sequence (`press @e13,@e14,@e15,@e16`) reports about
 * the plan it executed. Present only when the sequence form ran; a single-ref
 * press carries no `sequence` field.
 */
export type PressSequenceSummary = {
  /** How many keys of the plan were dispatched. Equals the plan length on success. */
  pressed: number;
  /** The planned refs in dispatch order, each with its `@` prefix. */
  refs: string[];
  /** Where each dispatched key landed, in plan order. */
  points: Point[];
};

/**
 * Internal runtime result for press/click. The daemon response layer turns
 * this into `PressCommandResponseData` via `buildInteractionResponseData`.
 */
export type PressCommandResult = ResolvedInteractionTarget & {
  backendResult?: Record<string, unknown>;
  message?: string;
  warning?: string;
  warningReason?: TouchWarningReason;
  evidence?: InteractionEvidence;
  settle?: SettleObservation;
  sequence?: PressSequenceSummary;
};

/**
 * Internal runtime result for fill. The daemon response layer turns this into
 * `FillCommandResponseData` via `buildInteractionResponseData`.
 */
export type FillCommandResult = ResolvedInteractionTarget & {
  text: string;
  warning?: string;
  warningReason?: TouchWarningReason;
  backendResult?: Record<string, unknown>;
  message?: string;
  evidence?: InteractionEvidence;
  settle?: SettleObservation;
};

/**
 * Internal runtime result for longpress. The daemon response layer turns this
 * into `LongPressCommandResponseData` via `buildInteractionResponseData`.
 */
export type LongPressCommandResult = ResolvedInteractionTarget & {
  durationMs?: number;
  backendResult?: Record<string, unknown>;
  message?: string;
  warning?: string;
  warningReason?: TouchWarningReason;
  settle?: SettleObservation;
};

/**
 * Internal runtime result for hover. The daemon response layer turns this
 * into `HoverCommandResponseData` via `buildInteractionResponseData`.
 */
export type HoverCommandResult = ResolvedInteractionTarget & {
  backendResult?: Record<string, unknown>;
  message?: string;
  warning?: string;
  settle?: SettleObservation;
};

/**
 * The `find` action determines which fields appear. Read-only actions can issue refs pinned to
 * `refsGeneration`. For `click`, `fill`, `focus`, and `type`, the pre-action `ref` is diagnostic
 * only. It has no generation and cannot be used as an `@ref` target.
 */
export type FindCommandResponseData = {
  ref?: string;
  refsGeneration?: number;
  found?: true;
  waitedMs?: number;
  text?: string;
  node?: SnapshotNode;
  /**
   * All `list` matches. Pin each supplied ref with `refsGeneration`. A match without a ref remains
   * readable.
   */
  matches?: Array<{ ref?: string; node: SnapshotNode }>;
  locator?: string;
  query?: string;
  x?: number;
  y?: number;
  message?: string;
  warning?: string;
  warningReason?: TouchWarningReason;
  /** Sentences about the screen the command read. The next two fields hold the same facts as data. */
  warnings?: string[];
  targetActivation?: IosTargetActivation;
  postGestureOutcome?: PostGestureOutcome;
  targetHittable?: boolean;
  hint?: string;
  settle?: SettleObservation;
  cost?: ResponseCost;
  /** The unit of the geometry above, present when the request asked for `coordinateUnit: 'dp'`. */
  coordinates?: ResponseCoordinates;
};

/**
 * Repeated-activation options shared by tap-like interactions: how many
 * times, how fast, how long each contact holds, and whether the pair is a
 * double-tap. Declared here (below both its consumers) so the backend
 * surface and the command-input parsers agree on one shape without either
 * importing the other.
 */
export type RepeatedInput = {
  count?: number;
  intervalMs?: number;
  holdMs?: number;
  jitterPx?: number;
  doubleTap?: boolean;
};
