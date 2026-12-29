/**
 * The snapshot data shapes ./snapshot.ts publishes. Type-only, so no import of it is evaluated;
 * every consumer reads them through @agent-device/kernel/snapshot.
 */
import type {
  SnapshotQualityState,
  SnapshotOptionKey,
  IosTargetActivationReason,
  IosTargetActivationPriorState,
  SNAPSHOT_VIEWPORT_SIZE_BRAND,
  SNAPSHOT_CAPTURE_SCALE_BRAND,
} from './snapshot.ts';

/**
 * Strategy used for this capture. Even on the same platform, switching strategies can produce
 * incomparable views of one screen.
 */
export type SnapshotCaptureBackend = 'tree' | 'queries' | 'private-ax' | 'android-helper';

/** Internal backends that evidence probes may select explicitly. */
export type SnapshotPreferredBackend = 'tree' | 'private-ax';

export type SnapshotQualityTiming = {
  acquisitionMs: number;
  presentationMs: number;
};

export type SnapshotQualityNote = {
  code: 'regular-geometry-clipped';
  clippedNodeCount: number;
  droppedNodeCount: number;
};

export type SnapshotQualityVerdict = {
  state: SnapshotQualityState;
  backend: SnapshotCaptureBackend;
  reason?: string;
  // 'deferred' = the penalty circuit breaker pre-selected a non-XCTest backend; nothing new
  // degraded on THIS capture (no repeated warning, no settle budget reset).
  // 'requested-backend' = the REQUEST pre-selected it (e.g. `snapshot --actions`,
  // which only the private-AX backend can serve). Nothing degraded at all, so it
  // must never surface as a degradation — not even through the one-shot latch
  // that exists to catch internally-armed penalties.
  // 'bridge-fallback' = the route left this capture on the XCTest runner because the AX bridge
  // could not serve it (for example its probe circuit is disabled for this app generation). The
  // runner served the screen; the disclosed fact is WHICH source served it, not a degradation of
  // the served capture.
  reasonCode?:
    | 'ax-rejected'
    | 'sparse-tree'
    | 'budget'
    | 'no-nodes'
    | 'capture-failed'
    | 'presentation-failed'
    | 'deferred'
    | 'requested-backend'
    | 'bridge-fallback';
  effectiveDepth?: number;
  collapsedLeafIndexes?: number[];
  /**
   * Coverage of an opt-in custom-action pass (`snapshot --actions`): how many
   * merged elements were eligible and how many the bounded pass reached. An
   * unread element is indistinguishable from one with no actions, so a partial
   * pass has to be disclosed rather than left to look complete.
   */
  customActions?: { read: number; candidates: number; truncated: number; blocked: boolean };
  /** Response-level phase timing for the backend named by `backend`. */
  timing?: SnapshotQualityTiming;
};

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Point = {
  x: number;
  y: number;
};

export type IosSnapshotObservation = {
  mode: 'observe-only';
  activationPerformed: false;
  /** XCTest's report alone cannot establish foreground ownership. */
  appState: 'runningForeground';
  appStateSource: 'xcuiapplication-state';
};

export type SnapshotOptions = {
  observeOnly?: boolean;
  interactiveOnly?: boolean;
  depth?: number;
  scope?: string;
  raw?: boolean;
  /**
   * Internal (never CLI-exposed): capture with this backend first regardless of
   * channel health. Evidence comparisons are only valid same-backend (backends
   * are not comparable views of a screen), so a corroboration probe must be
   * captured the way its baseline was.
   */
  preferredBackend?: SnapshotPreferredBackend;
  /**
   * Read accessibility custom actions for elements that merge their children
   * away. Opt-in because each such element costs its own accessibility round
   * trip; see `RawSnapshotNode.actions`.
   */
  customActions?: boolean;
};

export type SnapshotOptionValues = {
  observeOnly: boolean;
  interactiveOnly: boolean;
  depth: number;
  scope: string;
  raw: boolean;
  customActions: boolean;
  forceFull: boolean;
  includeHiddenContentHints: boolean;
  preferredBackend: SnapshotPreferredBackend;
};

/** The option-vocabulary view of the declared pairs, narrowed to `TKeys`. */
export type SnapshotOptionFields<TKeys extends SnapshotOptionKey = SnapshotOptionKey> = {
  [TKey in TKeys]?: SnapshotOptionValues[TKey];
};

/**
 * The bounded, non-actionable description of the element that occludes a covered node. It carries
 * only what the occlusion scan observed — presented role, an optional clipped accessible name, and
 * the cover's rect — and deliberately no ref: the cover may be a container the snapshot never
 * issues refs for, and naming it is diagnosis, not an invitation to target it.
 */
export type SnapshotCoveringNode = {
  /** The canonical persistent-bar kind or the cover's presented role. */
  kind: string;
  /** The cover's accessible name, trimmed and clipped to {@link SNAPSHOT_COVERING_LABEL_MAX_LENGTH}. */
  label?: string;
  /** The cover's positive rect as the scan measured it. */
  rect?: Rect;
  /**
   * Set when the cover is persistent bar chrome (tab bar, toolbar, navigation bar, bottom
   * navigation), read from the cover's type, role, and subrole. Absent for any other cover.
   */
  persistentBar?: true;
  /**
   * Set only by the touch receiver check, when the element a touch reaches lies inside the target's
   * rect. That element can be the target's own content, a nested control or an overlay. The
   * occlusion scan never sets it, because a cover it finds is a separate element.
   */
  insideTarget?: true;
  /**
   * Set when the cover is a persistent bar and scrolling can reveal the covered node clear of the
   * bar: a scrollable ancestor of the node reports hidden content toward the bar
   * (`hiddenContentBelow` with its frame reaching above the bar, or `hiddenContentAbove` with its
   * frame reaching below the bar), so a scroll in that ancestor moves the node off the bar.
   * The touch refusal still stands at the current scroll position; the audit reads this fact to
   * stay silent about controls a scroll can reveal. Absent for any other cover and when no scroll
   * can reveal the node, such as a list already scrolled to its end or a fixed control.
   */
  scrollCanReveal?: true;
};

/** Evidence from an exact English React Native iOS value signature, not proof of its renderer. */
export type IosValueSemantics = {
  source: 'react-native-ios-value-heuristic';
  encoding: 'en';
  role?: string;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  busy?: true;
};

type SnapshotNodeFields = {
  index: number;
  type?: string;
  role?: string;
  subrole?: string;
  label?: string;
  value?: string;
  /** Derived RN evidence; value and native type/role remain verbatim. Explicit facts take precedence. */
  iosValueSemantics?: IosValueSemantics;
  /** Role facts proven on the complete acquisition before projection could remove their evidence. */
  roleContext?: SnapshotRoleContext;
  /**
   * Android content description when it is not already the `label`. An Android node is
   * labelled by its text and falls back to the content description only when it has none,
   * so an accessibility label the app set beside visible text (a labelled text view, a
   * filled or hinted field) is carried here for consumers that want the accessible name.
   */
  contentDescription?: string;
  /**
   * Android view text when it is not already the `label`: the empty string on a view that has
   * a content description and no text, where the description is the label. Absent otherwise,
   * so `text ?? label` is the text the view shows.
   */
  text?: string;
  /** The Android helper capped the text, so `label` and `value` hold only its prefix. */
  textClipped?: boolean;
  identifier?: string;
  rect?: Rect;
  enabled?: boolean;
  selected?: boolean;
  /** Checked state of a checkable control (switch, checkbox, radio); absent means not checkable or unavailable. */
  checked?: boolean | 'mixed';
  focused?: boolean;
  /** Accessibility heading flag an app set on the node; absent means not a heading or unavailable. */
  heading?: boolean;
  /** Localized role description an app set beside the native class, verbatim (`Tab`, `Tab List`, `Link`). */
  roleDescription?: string;
  /** Native accessibility facts; absent means unavailable, not false. */
  editable?: boolean;
  password?: boolean;
  hintShowing?: boolean;
  /**
   * Placeholder text of a text field (the Android hint), whether or not the field is showing it.
   * Absent when the field has none or the producer did not read it.
   */
  placeholder?: string;
  /** Accessibility selection offsets, never a character count or proof of value equality. */
  selectionStart?: number;
  selectionEnd?: number;
  visibleToUser?: boolean;
  /** Raw Android snapshots only. Absent when the helper did not report accessibility importance. */
  importantForAccessibility?: boolean;
  /** UIKit `isUserInteractionEnabled`; absent means the producer did not read it, not false. */
  userInteractionEnabled?: boolean;
  /**
   * UIKit accessibility hit-test point (`XC_kAXXCAttributeVisiblePoint`), published when a node
   * outside an enclosing scroll container's frame was proven visible on screen.
   */
  visiblePoint?: Point;
  hittable?: boolean;
  clickable?: boolean;
  focusable?: boolean;
  longClickable?: boolean;
  scrollable?: boolean;
  depth?: number;
  parentIndex?: number;
  pid?: number;
  bundleId?: string;
  /**
   * Android status/navigation bar subtree membership, retained when ancestors are omitted.
   * Shade headers, dialogs, and other SystemUI overlays are not bars. Absent means the
   * producer did not establish bar membership.
   */
  systemBar?: 'status' | 'navigation';
  appName?: string;
  windowTitle?: string;
  surface?: string;
  /** Keyboard tap-surface membership, including hosted app controls; independent of settle ownership.
   * Omission means unevaluated. Survives ancestor removal. */
  keyboardOwned?: boolean;
  /** Android: the node belongs to a `TYPE_INPUT_METHOD` window (the software keyboard itself).
   * Unlike `keyboardOwned`, it never marks app controls the keyboard hosts. */
  inputMethodWindow?: true;
  /**
   * Content above the visible area that scrolling can reveal. Vertical axis by construction: no
   * producer publishes it for a horizontal-only scroller.
   */
  hiddenContentAbove?: boolean;
  /** Content below the visible area that scrolling can reveal. Vertical axis by construction. */
  hiddenContentBelow?: boolean;
  interactionBlocked?: 'covered';
  /**
   * Bounded description of the element the geometric occlusion scan found drawing on top of this
   * node, published together with `interactionBlocked: 'covered'` so a refusal can name the culprit
   * instead of only the fact of coverage. Absent when the covered decision came from a
   * backend-policy annotation that reports a boolean, and when the cover the scan found is an
   * anonymous container no reader could recognize; both refusals keep the generic recovery rather
   * than guessing a culprit. This is a description, not an authorization: it carries no ref and is
   * never an actionable target.
   */
  coveredBy?: SnapshotCoveringNode;
  presentationHints?: string[];
  /**
   * Backend-minted ref for this node, when the capture backend already assigns a
   * stable, actionable ref (e.g. the web/agent-browser backend resolves actions
   * against its own `@eN` refs). `attachRefs` preserves this instead of re-minting
   * a dense positional ref, so the ref an agent sees in the snapshot is the same
   * ref the backend can resolve on the next action. Absent for backends that do
   * not mint refs — those fall back to dense `e${index}` numbering.
   */
  ref?: string;
  /**
   * Accessibility custom actions the element exposes (iOS
   * `UIAccessibilityCustomAction`, React Native `accessibilityActions`). Merged
   * cards publish their real affordances here instead of as child elements, so
   * this is often the only evidence that a collapsed node has any. Populated by
   * opt-in captures only — see `snapshot --actions`.
   */
  actions?: string[];
};

export type HiddenContentHint = {
  hiddenContentAbove?: true;
  hiddenContentBelow?: true;
};

/**
 * Keyboard evidence in the node coordinate space: `visible` measured; `derived` from the shared
 * docked-tree policy before projection; `visibility-only` boolean; `tree-rejected` rejected geometry
 * against a usable viewport with optional visibility; `unmeasurable` unknown; `absent` explicit absence.
 * `treeBound`: read from the capture's own tree (iOS XCTest, Android, docked-tree), not a probe. A full
 * pre-projection iOS root scan proves absence; projected or partial nodes and omitted facts never do.
 */
export type SnapshotKeyboardBandFact =
  | { kind: 'visible'; frame: Rect; treeBound?: true }
  | { kind: 'derived'; derivation: 'docked-tree'; frame: Rect; treeBound?: true }
  | { kind: 'visibility-only'; visible: boolean }
  | { kind: 'tree-rejected'; derivation: 'docked-tree'; visible?: boolean }
  | { kind: 'absent'; treeBound?: true }
  | { kind: 'unmeasurable'; reason: string };

/**
 * Modal state of the captured app content before filtering or scoping. Positive evidence gives
 * `presented` even in a partial tree. Only a complete reading that rules out a modal gives
 * `absent`. Without positive evidence, a depth limit that cuts off the tree, missing UIKit
 * classes or incomplete window information give `unknown`.
 */
export type PresentedSurface = 'presented' | 'absent' | 'unknown';

/**
 * Positive, finite dimensions of the surface used for node rects. iOS reports the oriented app
 * window, including in Split View. Android and Apple TV use screen bounds. Tizen and webOS report
 * the layout viewport in CSS pixels, which can differ from screenshot pixels.
 *
 * The field is absent when the producer measures no single surface, as on macOS, web, and Linux.
 * For gesture bounds, also account for the app window and keyboard.
 */
export type SnapshotViewportSize = {
  width: number;
  height: number;
} & SnapshotViewportSizeBrand;
export type SnapshotViewportSizeBrand = {
  readonly [SNAPSHOT_VIEWPORT_SIZE_BRAND]: 'validated';
};

/**
 * Screenshot pixels per rect unit, published by a producer whose own screenshots magnify its rects:
 * a TV app page's `visualViewport.scale`, which a meta viewport sets and which the page's
 * `devicePixelRatio` does not predict. Positive and finite by construction:
 * `snapshotCaptureScaleFrom` from `@agent-device/kernel/rect` is the sole construction path, and the
 * brand keeps a plain number from standing in for one.
 */
export type SnapshotCaptureScale = number & SnapshotCaptureScaleBrand;
export type SnapshotCaptureScaleBrand = {
  readonly [SNAPSHOT_CAPTURE_SCALE_BRAND]: 'validated';
};

export type RawSnapshotNode = SnapshotNodeFields & {
  /** Capture-local link to a hit-tested cover. Consumed before publication. */
  policyCoverIndex?: number;
};

export type SnapshotNode = SnapshotNodeFields & {
  /**
   * Address for this node. Apple, Android, and Linux use dense `e${index}` numbering. Web
   * preserves the refs issued by its backend. A node without a ref has no `rect`. You can still
   * read it with text selectors, `find`, `wait`, or `get`, but cannot target it for an action.
   */
  ref?: string;
  /**
   * Normalized role shown in text output: a category, never proof of a state. `type` keeps the raw
   * platform class. Captured nodes include `kind` even if they have no ref.
   */
  kind?: string;
  /**
   * Marks a label or identifier omitted from output because it equals the nearest ancestor's
   * value. Selectors, waits, and replay use the original tree.
   */
  inheritsLabel?: true;
  inheritsIdentifier?: true;
};

export type SnapshotAddressableNode = SnapshotNode & { ref: string };

/**
 * Foreground repair during this command. `priorState` is the app's state before activation.
 * `otherActiveApplicationPid` appears only when exactly one other app had an active accessibility
 * session. It establishes neither ordering nor a bundle ID.
 */
export type IosTargetActivation = Readonly<{
  reason: IosTargetActivationReason;
  priorState: IosTargetActivationPriorState;
  otherActiveApplicationPid?: number;
}>;

export type SnapshotUnchanged = {
  ageMs: number;
  nodeCount: number;
  interactiveOnly?: boolean;
  scope?: string;
};

export type SnapshotVisibilityReason =
  | 'offscreen-nodes'
  | 'scroll-hidden-above'
  | 'scroll-hidden-below';

export type SnapshotVisibility = {
  partial: boolean;
  visibleNodeCount: number;
  totalNodeCount: number;
  reasons: SnapshotVisibilityReason[];
};

export type ScreenshotOverlayRef = {
  ref: string;
  label?: string;
  rect: Rect;
  overlayRect: Rect;
  center: Point;
};

/**
 * How a capture's nodes get the ref an agent addresses them by.
 *
 * - `dense` — the capture's producer mints no refs, so this layer numbers the tree `e1…eN` and
 *   every node becomes addressable by its position.
 * - `backend-issued` — the producer resolves actions against refs of its own (`e${n}` minted by
 *   the backend, in tree order and not dense), so a ref this layer invented would name nothing.
 *   A node the producer did not issue a ref for stays ref-less: present to a reader, absent from
 *   the addressable namespace.
 */
export type SnapshotRefMinting = 'dense' | 'backend-issued';

export type SplitRef = {
  base: string;
  generation?: number;
}; /** The vocabulary family a capture's `type`/`role` strings come from, decided by its producer. */
export type SnapshotRoleDialect = 'apple' | 'android' | 'macos' | 'web' | 'linux' | 'harmonyos';

/** The container that owns an iOS button item, proven on the acquisition before projection. */
export type SnapshotTabOwner = 'tab-bar' | 'segmented-control';

/**
 * Role facts an acquisition proved on its complete tree and that projection or scoping may later
 * remove the evidence for. Absence proves no owner.
 */
export type SnapshotRoleContext = Readonly<{ tabOwner?: SnapshotTabOwner }>;

/** The node facts role resolution reads; every other field of a node is irrelevant to its kind. */
export type SnapshotRoleEvidence = Readonly<{
  type?: string;
  role?: string;
  editable?: boolean;
  heading?: boolean;
  roleDescription?: string;
  iosValueSemantics?: Readonly<{ role?: string }>;
  roleContext?: SnapshotRoleContext;
}>;

export type SnapshotRoleTreeNode = SnapshotRoleEvidence &
  Readonly<{ index: number; parentIndex?: number }>;
