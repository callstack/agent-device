import type {
  Rect,
  Point,
  SnapshotOptions,
  SnapshotOptionValues,
  SnapshotOptionFields,
  RawSnapshotNode,
  SnapshotNode,
  SnapshotAddressableNode,
  SnapshotRefMinting,
  SplitRef,
  SnapshotRoleDialect,
  SnapshotTabOwner,
  SnapshotRoleEvidence,
  SnapshotRoleTreeNode,
} from './snapshot-types.ts';

export type {
  SnapshotCaptureBackend,
  SnapshotPreferredBackend,
  SnapshotQualityNote,
  SnapshotQualityVerdict,
  Rect,
  Point,
  IosSnapshotObservation,
  SnapshotOptions,
  SnapshotOptionFields,
  SnapshotCoveringNode,
  IosValueSemantics,
  RawSnapshotNode,
  HiddenContentHint,
  SnapshotKeyboardBandFact,
  PresentedSurface,
  SnapshotViewportSize,
  SnapshotCaptureScale,
  SnapshotNode,
  SnapshotAddressableNode,
  IosTargetActivation,
  SnapshotUnchanged,
  SnapshotVisibility,
  ScreenshotOverlayRef,
  SnapshotRefMinting,
  SplitRef,
  SnapshotRoleDialect,
  SnapshotRoleEvidence,
} from './snapshot-types.ts';

/**
 * The verdict states a capture plan may stamp. This tuple is the ONE declaration of that
 * vocabulary, and `SnapshotQualityVerdict['state']` is its projection; readers hold exhaustive maps
 * over the union instead of importing this module, because the eager-closure gate freezes their
 * loading shape (#2872). This tuple and the Apple runner's `SnapshotQualityState.allCases` are each
 * pinned as a set to `contracts/fixtures/ios-snapshot-quality-states.json`, so a state one side
 * renames, adds, or deletes without the other goes red there instead of arriving as a verdict the
 * host cannot name — which reads as verdict-absent and drops the disclosure with it.
 */
export const SNAPSHOT_QUALITY_STATES = ['healthy', 'recovered', 'sparse'] as const;

export type SnapshotQualityState = (typeof SNAPSHOT_QUALITY_STATES)[number];

// The snapshot capture family stated ONCE as option key ↔ command-flag key.
//
// The same pair (`customActions` ↔ `snapshotCustomActions`, and its seven
// siblings) used to be re-typed by hand at every seam that carries a snapshot
// request across the option/flag vocabulary line — the CLI reader, the client
// option projection, the daemon capture inputs, the presentation key. Each copy
// restated a fact already stated here and decided nothing, so a new snapshot
// option cost one edit per seam and a missed seam dropped the option silently.
//
// Declared in the kernel because both vocabularies are declared here
// (SnapshotOptions) and above (`CommandFlags` in contracts), so this is
// the lowest point both sides can read. This generalises the shipped
// `screenshotFlagsFromOptions`/`screenshotOptionsFromFlags` pair for the
// screenshot family.
//
// Every projection takes an EXPLICIT key list: a seam admits the options it
// routes and no more, so adding a pair here never silently widens a seam that
// cannot honour it.
//
// Exported only because the exported types below say `typeof` it — this const
// is not itself public API, so the rationale stays a source comment (stripped
// from the published .d.ts) instead of a bundled JSDoc block.
/** The CLI/daemon flag key for each snapshot capture option, by option name. */
export const SNAPSHOT_OPTION_FLAGS = {
  interactiveOnly: 'snapshotInteractiveOnly',
  depth: 'snapshotDepth',
  scope: 'snapshotScope',
  raw: 'snapshotRaw',
  observeOnly: 'snapshotObserveOnly',
  customActions: 'snapshotCustomActions',
  forceFull: 'snapshotForceFull',
  includeHiddenContentHints: 'snapshotIncludeHiddenContentHints',
  preferredBackend: 'snapshotPreferredBackend',
} as const;

export type SnapshotOptionKey = keyof typeof SNAPSHOT_OPTION_FLAGS;

/** The flag-vocabulary view of the declared pairs, narrowed to `TKeys`. */
export type SnapshotOptionFlagFields<TKeys extends SnapshotOptionKey = SnapshotOptionKey> = {
  [TKey in TKeys as (typeof SNAPSHOT_OPTION_FLAGS)[TKey]]?: SnapshotOptionValues[TKey];
};

/**
 * Option keys a `snapshot`/`diff` command request carries end to end. `scope` is
 * resolved against the session before capture, so seams that resolve it spread
 * this projection and then override that one key.
 */
export const SNAPSHOT_COMMAND_OPTION_KEYS = [
  'observeOnly',
  'interactiveOnly',
  'depth',
  'scope',
  'raw',
  'customActions',
  'forceFull',
] as const;

/**
 * The snapshot capture options a `snapshot`/`diff` request is stated in, in
 * every vocabulary that names them: the public SDK type, the internal request
 * bag and the command runtime options each reference THIS type instead of
 * re-listing the same six keys.
 */
export type SnapshotCommandOptionFields = SnapshotOptionFields<
  (typeof SNAPSHOT_COMMAND_OPTION_KEYS)[number]
>;

/** Option keys a daemon runtime capture input carries; `forceFull` is a command-level concern. */
export const SNAPSHOT_CAPTURE_OPTION_KEYS = [
  'observeOnly',
  'interactiveOnly',
  'preferredBackend',
  'depth',
  'scope',
  'raw',
  'customActions',
  'includeHiddenContentHints',
] as const;

/** Option keys that identify a presentation; see {@link buildSnapshotPresentationKey}. */
export const SNAPSHOT_PRESENTATION_OPTION_KEYS = [
  'depth',
  'interactiveOnly',
  'raw',
  'scope',
  'customActions',
] as const;

/**
 * Reads the declared options out of a flags bag. Every requested key is present
 * (possibly `undefined`), matching what the hand-written copies produced.
 */
export function snapshotOptionsFromFlags<const TKeys extends readonly SnapshotOptionKey[]>(
  flags: SnapshotOptionFlagFields | undefined,
  keys: TKeys,
): SnapshotOptionFields<TKeys[number]> {
  return Object.fromEntries(
    keys.map((key) => [key, flags?.[SNAPSHOT_OPTION_FLAGS[key]]]),
  ) as SnapshotOptionFields<TKeys[number]>;
}

/** Writes the declared options back into flag vocabulary, dropping absent values. */
export function snapshotFlagsFromOptions<const TKeys extends readonly SnapshotOptionKey[]>(
  options: SnapshotOptionFields | undefined,
  keys: TKeys,
): SnapshotOptionFlagFields<TKeys[number]> {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const value = options?.[key];
      return value === undefined ? [] : [[SNAPSHOT_OPTION_FLAGS[key], value]];
    }),
  ) as SnapshotOptionFlagFields<TKeys[number]>;
}

export type SnapshotPresentationFlagInput = SnapshotOptionFlagFields<
  (typeof SNAPSHOT_PRESENTATION_OPTION_KEYS)[number]
>;

/** The options that decide a capture's node set, and so the refs minted on it. */
export type SnapshotPresentation = SnapshotOptionFields<
  (typeof SNAPSHOT_PRESENTATION_OPTION_KEYS)[number]
>;

/** Upper bound for a covering-node label carried in diagnostics; longer names are clipped. */
export const SNAPSHOT_COVERING_LABEL_MAX_LENGTH = 80;

/** @internal Exported only so `kernel/rect` can mint values of {@link SnapshotViewportSize}. */
export declare const SNAPSHOT_VIEWPORT_SIZE_BRAND: unique symbol;

/** @internal Exported only so `kernel/rect` can mint values of {@link SnapshotCaptureScale}. */
export declare const SNAPSHOT_CAPTURE_SCALE_BRAND: unique symbol;

/**
 * The kind a consumer presents for a node: the `kind` construction published, else (a hand-built
 * node that never went through {@link attachRefs}) the same resolver without producer context.
 */
export function snapshotNodeKind(node: RawSnapshotNode & { kind?: string }): string {
  return node.kind ?? resolveSnapshotRole(node);
}

/**
 * Whether a node is static copy: kind `text`, or a `heading` whose class alone is text. A header
 * trait on a button or a container makes its kind `heading` without making it copy.
 */
export function isStaticTextNode(node: RawSnapshotNode & { kind?: string }): boolean {
  const kind = snapshotNodeKind(node);
  if (kind === 'text') return true;
  return kind === 'heading' && legacySnapshotRoleSpelling(node.type ?? '') === 'text';
}

/**
 * Reasons the Apple runner can stamp when serving a command required re-activating the session app
 * (#2682). Mirrors its `activateTarget(bundleId:reason:)` call sites.
 */
export const IOS_TARGET_ACTIVATION_REASONS = [
  'bundle_changed',
  'stale_target',
  'missing_after_wait',
  'interaction_foreground_guard',
] as const;

export type IosTargetActivationReason = (typeof IOS_TARGET_ACTIVATION_REASONS)[number];

/** Whether `value` is a reason the runner can stamp; the only gate consumers apply to the field. */
export function isIosTargetActivationReason(value: unknown): value is IosTargetActivationReason {
  return (
    typeof value === 'string' &&
    (IOS_TARGET_ACTIVATION_REASONS as readonly string[]).includes(value)
  );
}

/**
 * How XCTest reports an app running (`XCUIApplication.State`), in the SDK's raw order: unknown 0,
 * notRunning 1, suspended 2, plain background 3, foreground 4 — the SDK declares suspended on
 * non-macOS platforms only. This is the one declaration of those names; the `appState` runner
 * command answers the session app's state with them, and `RunnerTests+ApplicationStateRawValueTests`
 * ties them to the SDK enum. The `appState` path names states, so nothing here assigns a raw value;
 * only the activation decoder's raw table does.
 */
export const APPLE_APPLICATION_STATES = [
  'unknown',
  'notRunning',
  'runningBackgroundSuspended',
  'runningBackground',
  'runningForeground',
] as const;

export type AppleApplicationState = (typeof APPLE_APPLICATION_STATES)[number];

/**
 * States an activation could have been needed for: every Apple state except the foreground one,
 * which the runner skips `activate()` in and therefore stamps no fact about. Derived from the full
 * list so the two cannot drift, and in the SDK's raw order — a state added to the full list lands
 * here and must then be pinned natively before the decoder tie accepts it.
 */
export const IOS_TARGET_ACTIVATION_PRIOR_STATES = Object.freeze(
  APPLE_APPLICATION_STATES.filter(
    (state): state is Exclude<AppleApplicationState, 'runningForeground'> =>
      state !== 'runningForeground',
  ),
);

export type IosTargetActivationPriorState = (typeof IOS_TARGET_ACTIVATION_PRIOR_STATES)[number];

export function isAppleApplicationState(value: unknown): value is AppleApplicationState {
  return (
    typeof value === 'string' && (APPLE_APPLICATION_STATES as readonly string[]).includes(value)
  );
}

/**
 * Assign a display ref to every node, in the mode the capture's producer needs (see
 * `SnapshotRefMinting`).
 *
 * A node that already carries a backend-minted `ref` keeps it (see `RawSnapshotNode.ref`) — the
 * web/agent-browser backend resolves actions against its own refs, so re-minting a dense positional
 * ref here would make the snapshot show one ref while actions act on a different element.
 *
 * Under `dense` every node ends up addressable, as it always has. Under `backend-issued` only the
 * nodes the producer issued a ref for do: the rest stay ref-less, readable and searchable by their
 * text and tree position, and never an address — which is what `hasSnapshotRef` and
 * `snapshotRefBodies` report, and what a caller publishing an address must check.
 */
export function attachRefs(
  nodes: RawSnapshotNode[],
  minting: SnapshotRefMinting = 'dense',
  dialect?: SnapshotRoleDialect,
): SnapshotNode[] {
  return nodes.map((node, idx) => ({
    ...node,
    ...(node.ref === undefined && minting !== 'dense' ? {} : { ref: node.ref ?? `e${idx + 1}` }),
    kind: resolveSnapshotRole(node, dialect),
  }));
}

/**
 * Whether a node can be addressed by ref, narrowing the ref for callers that publish it as an
 * address (an overlay label, a settle tail entry, a ref pin). A ref-less node is readable and
 * searchable, never addressable.
 */
export function hasSnapshotRef(node: SnapshotNode): node is SnapshotAddressableNode {
  return node.ref !== undefined;
}

/**
 * The refs a set of ref-carrying records can be re-addressed by; a record with no ref contributes no
 * evidence. Typed over the field rather than over `SnapshotNode` so every site holding an optional
 * ref (a node, a competitor rect, a published match) answers the same question here instead of
 * restating the filter.
 */
export function snapshotRefBodies(refCarriers: readonly { ref?: string }[]): string[] {
  return refCarriers.flatMap((carrier) => (carrier.ref === undefined ? [] : [carrier.ref]));
}

/**
 * Versioned-ref grammar (#1076): a ref argument may carry an optional
 * `-s<generation>` suffix pinning it to the session snapshot generation that
 * minted it, e.g. `@e12-s3`. Snapshot output stays plain `e12` refs (the tree is
 * the most token-expensive artifact agents consume), except the CLI text of a
 * `--scope` snapshot, which prints every ref in this pinned form unless `--raw`
 * is set (ADR 0014).
 * Ref-issuing responses carry the generation ONCE as the additive
 * `refsGeneration` field.
 *
 * The separator is `-s` and nothing else: a printed ref is text an agent pastes
 * straight into a shell command, so the whole token must stay a plain literal
 * word for bash, zsh, and the command allow-rule matchers agents gate calls
 * with. The retired `~s` separator failed that (`~` is an EXTENDED_GLOB hazard in
 * zsh, and those matchers reject unquoted words containing it), which sent pasted
 * pins into sandboxed runs. `formatPinnedRef` is the kernel's writer of the form
 * (`pinnedRefText` in `packages/command-output/src/output-common.ts` renders the
 * same text for the CLI façade, which keeps its own spelling to stay inside the
 * ADR-0019 eager-closure budget; `output-common.test.ts` binds the two).
 * `splitRefGenerationSuffix` and `splitRecordedRefGenerationSuffix` are the only
 * readers of a token.
 */
export const REF_PIN_SEPARATOR = '-s';

/**
 * A pinned ref's generation suffix: the separator, then digits only, on a ref-shaped
 * token. Ref bodies are minted as `e<digits>` only, so one `-s<digits>` tail is never
 * ambiguous with a plain ref, a `key=value` selector, or a flag. The whole token must
 * match, so text such as `@e12-sales` is not read as a pin.
 */
const CURRENT_REF_GENERATION_SUFFIX = /^(@?e\d+)-s(\d+)$/;

/**
 * Retired input-only spelling of the pin, accepted where saved replay scripts
 * and recorded refs are read (`~s<generation>`). Never emitted.
 */
const LEGACY_REF_GENERATION_SUFFIX = /^(@?e\d+)~s(\d+)$/;

/** Tokens only a ref can be: a bare or `@`-prefixed `e<digit>` run. */
const REF_SHAPED_RE = /^@?e\d/;

/** Either pin separator, current or retired: present means the token is a pin attempt. */
const PIN_MARKER_RE = /~|-s/;

/** A plain ref token, with or without its `@`: the shape a frame issues. */
const PLAIN_REF_TOKEN_RE = /^@?e\d+$/;

/**
 * Whether a token can only be a ref: a plain ref (`@e12`), a pinned ref (`@e12-s3`), or a
 * ref-shaped token whose pin the grammar rejects (`@e12-s`, `@e12~s3`, `@e12-sales`). All
 * three are pin attempts, so a surface that reads one ref beside free text refuses them
 * instead of reading the second positional as trailing text — the retired spelling can
 * then never be dropped as a fallback label. Input that must also *resolve* the ref goes
 * through `splitRefGenerationSuffix`, which names the grammar. A token that is not
 * ref-shaped is never a ref here. Linear in the token's length: it adds no pattern of its
 * own beyond the anchored ones the split readers use.
 */
export function isRefToken(input: string): boolean {
  const trimmed = input.trim();
  if (!REF_SHAPED_RE.test(trimmed)) return false;
  const split = splitRefGenerationSuffix(trimmed);
  if (split === null) return true;
  return PLAIN_REF_TOKEN_RE.test(split.base);
}

/** Says what a retired pin becomes; part of every live-input refusal of the form. */
const REF_RETIRED_PIN_HINT =
  'The generation pin separator is "-s" (@e12-s3). The retired "~s" spelling is read only when a saved .ad script replays.';

/**
 * Live-input refusal for a ref token pinned with the retired separator, carrying the
 * exact fix (`@e12~s3` reads as `@e12-s3`). Returns null for any other token, including
 * a malformed one: those keep the generic malformed-suffix refusal, because there is no
 * fix to name.
 */
export function retiredRefPinRefusal(input: string): string | null {
  const legacy = LEGACY_REF_GENERATION_SUFFIX.exec(input.trim());
  if (!legacy) return null;
  return (
    `Invalid ref "${input.trim()}" — the pin separator "~s" is retired.` +
    ` Use ${formatPinnedRef(legacy[1]!, Number(legacy[2]))}. ${REF_RETIRED_PIN_HINT}`
  );
}

export const REF_GRAMMAR_HINT =
  'Refs look like @e12, optionally pinned to the snapshot generation that minted them: @e12-s3 (the ref, then "-s" and the refsGeneration reported by the issuing snapshot/find response).';

/**
 * Split an optional `-s<generation>` suffix off a ref token (`@e12-s3` or bare
 * `e12-s3`). `base` keeps the token's `@` prefix (or lack of one). Returns null
 * when a ref-shaped token carries a pin marker whose suffix does not match the
 * grammar — callers surface INVALID_ARGS with REF_GRAMMAR_HINT. This is the live
 * CLI grammar: the retired `~s` spelling is NOT accepted here.
 */
export function splitRefGenerationSuffix(input: string): SplitRef | null {
  return splitRefGenerationSuffixWith(input, CURRENT_REF_GENERATION_SUFFIX);
}

/**
 * Replay-input variant of `splitRefGenerationSuffix`: also strips the retired
 * `~s<generation>` spelling, because saved `.ad` scripts and refs recorded
 * before the separator changed still carry it. A malformed pin returns null and the
 * caller leaves the token untouched for the daemon to name, as it does for any token
 * this reader cannot split. Use it only where such saved text is read; live CLI input
 * goes through `splitRefGenerationSuffix`.
 */
export function splitRecordedRefGenerationSuffix(input: string): SplitRef | null {
  const trimmed = input.trim();
  const legacy = LEGACY_REF_GENERATION_SUFFIX.exec(trimmed);
  if (legacy) return { base: legacy[1]!, generation: Number(legacy[2]) };
  return splitRefGenerationSuffixWith(trimmed, CURRENT_REF_GENERATION_SUFFIX);
}

function splitRefGenerationSuffixWith(input: string, suffix: RegExp): SplitRef | null {
  const trimmed = input.trim();
  const match = suffix.exec(trimmed);
  if (match) return { base: match[1]!, generation: Number(match[2]) };
  // A token that starts with a pin marker has no ref to pin: reject it instead of
  // handing back a base that no ref namespace contains.
  if (startsWithPinMarker(trimmed)) return null;
  // A ref-shaped token carrying a pin marker is a pin attempt, never a plain
  // ref: a non-numeric tail (`@e12-s`, `@e12-s3x`) or the retired marker on a
  // live-input path is malformed, so reject it and let the caller name the
  // grammar instead of resolving a ref body that was never minted. A token that
  // is not ref-shaped is passed through: it is a selector or text, and only
  // `-s`-shaped text such as `label=value-s` carries the separator by accident.
  if (REF_SHAPED_RE.test(trimmed) && PIN_MARKER_RE.test(trimmed)) return null;
  return { base: trimmed };
}

function startsWithPinMarker(token: string): boolean {
  return token.startsWith('~') || token.startsWith(REF_PIN_SEPARATOR);
}

/**
 * The kernel's writer of the pinned-ref form: renders `@<body>` plus
 * `REF_PIN_SEPARATOR` and the generation, ready to paste into a command. The
 * body may be passed with or without its `@`. `pinnedRefText` in
 * `packages/command-output/src/output-common.ts` renders the same text for the
 * CLI façade within its eager-closure budget; `output-common.test.ts` binds them.
 */
export function formatPinnedRef(ref: string, generation: number): string {
  const body = ref.startsWith('@') ? ref.slice(1) : ref;
  return `@${body}${REF_PIN_SEPARATOR}${generation}`;
}

export function normalizeRef(input: string): string | null {
  // Node lookup always uses the plain ref; the generation suffix is stripped
  // here so every existing parse site accepts the pinned form (#1076).
  const split = splitRefGenerationSuffix(input);
  if (!split) return null;
  const trimmed = split.base;
  if (trimmed.startsWith('@')) {
    const ref = trimmed.slice(1);
    return ref ? ref : null;
  }
  if (trimmed.startsWith('e')) return trimmed;
  return null;
}

export function findNodeByRef(nodes: SnapshotNode[], ref: string): SnapshotNode | null {
  return nodes.find((node) => node.ref === ref) ?? null;
}

export function buildSnapshotPresentationKey(flags: SnapshotOptions | undefined): string {
  return JSON.stringify({
    interactiveOnly: flags?.interactiveOnly === true,
    depth: typeof flags?.depth === 'number' ? flags.depth : null,
    scope: flags?.scope?.trim() || null,
    raw: flags?.raw === true,
    // A capture that asked for custom actions is not the same presentation as
    // one that did not: without this, 'snapshot' then 'snapshot --actions' on a
    // still screen reports 'unchanged' and never delivers what was asked for.
    customActions: flags?.customActions === true,
  });
}

/**
 * Whether two captures read one presentation, so a diff between them compares like with like
 * (#4486): a full tree holds nodes an interactive read omits, and a scoped, depth-limited, raw or
 * custom-action read holds a different node set than a plain one. An absent presentation is
 * the default full tree, as on SnapshotState.
 */
export function isSameSnapshotPresentation(
  a: SnapshotPresentation | undefined,
  b: SnapshotPresentation | undefined,
): boolean {
  return buildSnapshotPresentationKey(a) === buildSnapshotPresentationKey(b);
}

export function centerOfRect(rect: Rect): Point {
  return {
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
  };
}

/** Normalized class or role name → canonical kind. Keys are lowercase, prefix-free class leaves. */
const CANONICAL_ROLES: Readonly<Record<string, string>> = {
  application: 'application',
  axapplication: 'application',
  window: 'window',
  axwindow: 'window',
  axfloatingwindow: 'window',
  axsystemfloatingwindow: 'window',
  button: 'button',
  axbutton: 'button',
  imagebutton: 'button',
  materialbutton: 'button',
  appcompatbutton: 'button',
  voicedictationbutton: 'button',
  statictext: 'text',
  text: 'text',
  label: 'text',
  checkedtextview: 'text',
  rctparagraphcomponentview: 'text',
  axstatictext: 'text',
  textbox: 'text-field',
  textfield: 'text-field',
  securetextfield: 'text-field',
  edittext: 'text-field',
  reactedittext: 'text-field',
  textinputedittext: 'text-field',
  appcompatedittext: 'text-field',
  autocompletetextview: 'text-field',
  multiautocompletetextview: 'text-field',
  axtextfield: 'text-field',
  textview: 'text-view',
  textarea: 'text-view',
  axtextarea: 'text-view',
  searchfield: 'search',
  searchview: 'search',
  searchbox: 'search',
  search: 'search',
  switch: 'switch',
  switchcompat: 'switch',
  switchmaterial: 'switch',
  togglebutton: 'switch',
  checkbox: 'checkbox',
  materialcheckbox: 'checkbox',
  axcheckbox: 'checkbox',
  radio: 'radio',
  radiobutton: 'radio',
  axradiobutton: 'radio',
  slider: 'slider',
  seekbar: 'slider',
  appcompatseekbar: 'slider',
  axslider: 'slider',
  combobox: 'combobox',
  spinner: 'combobox',
  axcombobox: 'combobox',
  spinbutton: 'spinbutton',
  stepper: 'spinbutton',
  numberpicker: 'spinbutton',
  picker: 'picker',
  tab: 'tab',
  bottomnavigationitemview: 'tab',
  tablayout$tabview: 'tab',
  tabbar: 'tab-bar',
  tablist: 'tab-bar',
  tablayout: 'tab-bar',
  tabwidget: 'tab-bar',
  tabhost: 'tab-bar',
  bottomnavigationview: 'tab-bar',
  segmentedcontrol: 'segmented-control',
  heading: 'heading',
  link: 'link',
  axlink: 'link',
  image: 'image',
  img: 'image',
  imageview: 'image',
  aximage: 'image',
  group: 'group',
  view: 'group',
  viewgroup: 'group',
  framelayout: 'group',
  linearlayout: 'group',
  relativelayout: 'group',
  constraintlayout: 'group',
  list: 'list',
  listview: 'list',
  abslistview: 'list',
  recyclerview: 'list',
  gridview: 'list',
  axlist: 'list',
  listitem: 'list-item',
  collectionview: 'collection',
  cell: 'cell',
  axcell: 'cell',
  row: 'row',
  table: 'table',
  axtable: 'table',
  scrollview: 'scroll-area',
  horizontalscrollview: 'scroll-area',
  nestedscrollview: 'scroll-area',
  scrollarea: 'scroll-area',
  axscrollarea: 'scroll-area',
  scrollbar: 'scrollbar',
  axscrollbar: 'scrollbar',
  tree: 'tree',
  axoutline: 'tree',
  treeitem: 'tree-item',
  navigationbar: 'navigation-bar',
  toolbar: 'toolbar',
  axtoolbar: 'toolbar',
  menu: 'menu',
  menulistpopup: 'menu',
  axmenu: 'menu',
  menubar: 'menu-bar',
  axmenubar: 'menu-bar',
  menuitem: 'menu-item',
  menubaritem: 'menu-item',
  axmenuitem: 'menu-item',
  axmenubaritem: 'menu-item',
  alert: 'alert',
  alertdialog: 'alert',
  dialog: 'dialog',
  bottomsheetdialog: 'dialog',
  axdialog: 'dialog',
  axsystemdialog: 'dialog',
  sheet: 'sheet',
  axsheet: 'sheet',
  activityindicator: 'activity-indicator',
  progressindicator: 'progress-indicator',
  progressbar: 'progress-indicator',
  statusbar: 'status',
  status: 'status',
  webview: 'webview',
  document: 'document',
  axwebarea: 'document',
  keyboard: 'keyboard',
  softinputwindow: 'keyboard',
  key: 'key',
  keyboard$key: 'key',
  form: 'form',
  paragraph: 'paragraph',
  option: 'option',
  note: 'note',
  separator: 'separator',
  tooltip: 'tooltip',
  timer: 'timer',
  audio: 'audio',
  video: 'video',
  footnote: 'footnote',
  titlebar: 'title-bar',
  dateeditor: 'date-editor',
  radiogroup: 'radiogroup',
};

/** Where one producer family spells a class differently from the shared table. */
const DIALECT_ROLES: Readonly<
  Partial<Record<SnapshotRoleDialect, Readonly<Record<string, string>>>>
> = {
  android: { textview: 'text' },
};

/** Kinds an explicit `editable=true` keeps; any other class becomes a text field. */
const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set([
  'text-field',
  'text-view',
  'search',
  'combobox',
]);

/** The exact, case- and whitespace-normalized English role descriptions read as declared roles. */
const DESCRIPTION_ROLE_KEYS: Readonly<Record<string, string>> = {
  link: 'link',
  alert: 'alert',
  checkbox: 'checkbox',
  'combo box': 'combobox',
  menu: 'menu',
  'menu bar': 'menubar',
  'menu item': 'menuitem',
  'progress bar': 'progressbar',
  'radio button': 'radiobutton',
  'radio group': 'radiogroup',
  'scroll bar': 'scrollbar',
  'spin button': 'spinbutton',
  switch: 'switch',
  tab: 'tab',
  'tab list': 'tablist',
  timer: 'timer',
  'tool bar': 'toolbar',
  heading: 'heading',
  header: 'heading',
};

/** Native UIKit classes that are tab items by themselves, matched exactly. */
const IOS_TAB_ITEM_CLASSES: ReadonlySet<string> = new Set(['_UITabButton', 'UITabBarButton']);

const TAB_OWNERS: Readonly<Record<string, SnapshotTabOwner>> = {
  tabbar: 'tab-bar',
  segmentedcontrol: 'segmented-control',
};

/** Wrappers the iOS tab-ownership walk may pass through between an item and its owner. */
const IOS_STRUCTURAL_WRAPPERS: ReadonlySet<string> = new Set(['other', 'group']);

/**
 * The node's canonical kind, from typed evidence in precedence order: explicit `editable=true`,
 * then `heading=true`, then a recognized declared role (`iosValueSemantics.role`, then an
 * allowlisted `roleDescription`), then the native class with its carried tab ownership, and
 * otherwise the released unknown-type spelling. `editable=false`, `heading=false`, disabled,
 * checked, password and selected facts never change the kind: `kind` is a category (#3531), never
 * proof of a state.
 */
export function resolveSnapshotRole(
  node: SnapshotRoleEvidence,
  dialect?: SnapshotRoleDialect,
): string {
  const native = nativeRole(node, dialect);
  if (node.editable === true) {
    return native !== undefined && TEXT_INPUT_ROLES.has(native) ? native : 'text-field';
  }
  if (node.heading === true) return 'heading';
  return declaredRole(node) ?? native ?? legacySnapshotRoleSpelling(node.type ?? 'Element');
}

function nativeRole(
  node: SnapshotRoleEvidence,
  dialect: SnapshotRoleDialect | undefined,
): string | undefined {
  const type = node.type ?? 'Element';
  const role = classRole(type, dialect) ?? macosNativeRole(node, dialect);
  if (role !== 'button') return role;
  const tabItem =
    IOS_TAB_ITEM_CLASSES.has(node.role ?? '') || isSnapshotTabOwner(node.roleContext?.tabOwner);
  return tabItem ? 'tab' : role;
}

/** A macOS `type` can be an unknown subrole; the published AX role then names the category. */
function macosNativeRole(
  node: SnapshotRoleEvidence,
  dialect: SnapshotRoleDialect | undefined,
): string | undefined {
  const role = node.role;
  if (!role?.startsWith('AX') || (dialect !== 'macos' && dialect !== undefined)) return undefined;
  return classRole(role, dialect);
}

function classRole(type: string, dialect: SnapshotRoleDialect | undefined): string | undefined {
  const key = classKey(type, dialect);
  const dialectRoles = dialect === undefined ? undefined : DIALECT_ROLES[dialect];
  if (dialectRoles && Object.hasOwn(dialectRoles, key)) return dialectRoles[key];
  if (dialect === undefined && key === 'textview') {
    return isReleasedAndroidClass(type) ? 'text' : 'text-view';
  }
  return Object.hasOwn(CANONICAL_ROLES, key) ? CANONICAL_ROLES[key] : undefined;
}

/**
 * Lowercase class name without the XCUI prefix. An Android producer's dotted class resolves by its
 * leaf (`$` nested names stay whole). Without producer context only the released Android package
 * prefixes count, because a dotted name alone is not proof of Android.
 */
function classKey(type: string, dialect: SnapshotRoleDialect | undefined): string {
  const key = type
    .trim()
    .replaceAll(/XCUIElementType/gi, '')
    .toLowerCase();
  const javaClass =
    dialect === 'android' || (dialect === undefined && isReleasedAndroidClass(type));
  return javaClass && key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
}

/**
 * The role the app declared, when it names one. A declared `group` is dropped: the text presenter
 * hides an unlabeled `group` line, and the class spelling printed that line before #3531.
 */
function declaredRole(node: SnapshotRoleEvidence): string | undefined {
  const semanticRole = node.iosValueSemantics?.role;
  if (semanticRole !== undefined && Object.hasOwn(CANONICAL_ROLES, semanticRole)) {
    const role = CANONICAL_ROLES[semanticRole];
    if (role !== 'group') return role;
  }
  const description = node.roleDescription?.trim().replaceAll(/\s+/g, ' ').toLowerCase();
  if (description === undefined || !Object.hasOwn(DESCRIPTION_ROLE_KEYS, description)) {
    return undefined;
  }
  return CANONICAL_ROLES[DESCRIPTION_ROLE_KEYS[description]!];
}

function isSnapshotTabOwner(value: unknown): value is SnapshotTabOwner {
  return value === 'tab-bar' || value === 'segmented-control';
}

/**
 * Records `roleContext.tabOwner` on each iOS `Button` whose owning ancestry is a `TabBar` or
 * `SegmentedControl`, passing only structural `Other`/`Group` wrappers. Any other ancestor (a
 * control, a tab item, a content container) ends the walk without an owner, as do missing and
 * cyclic ancestry. Runs on the complete acquisition so scoped projections keep the fact; the Swift
 * runner applies the same rule to its own acquisition (`SnapshotAcquisition`).
 */
export function annotateIosTabOwnership<T extends SnapshotRoleTreeNode>(nodes: readonly T[]): T[] {
  const byIndex = new Map(nodes.map((node) => [node.index, node]));
  return nodes.map((node) => {
    const tabOwner = iosTabOwnerOf(node, byIndex);
    return tabOwner === undefined
      ? node
      : { ...node, roleContext: { ...node.roleContext, tabOwner } };
  });
}

function iosTabOwnerOf(
  node: SnapshotRoleTreeNode,
  byIndex: ReadonlyMap<number, SnapshotRoleTreeNode>,
): SnapshotTabOwner | undefined {
  if (classKey(node.type ?? '', 'apple') !== 'button') return undefined;
  const visited = new Set([node.index]);
  let parentIndex = node.parentIndex;
  while (parentIndex !== undefined && !visited.has(parentIndex)) {
    visited.add(parentIndex);
    const parent = byIndex.get(parentIndex);
    if (parent === undefined) return undefined;
    const key = classKey(parent.type ?? '', 'apple');
    if (Object.hasOwn(TAB_OWNERS, key)) return TAB_OWNERS[key];
    if (!IOS_STRUCTURAL_WRAPPERS.has(key)) return undefined;
    parentIndex = parent.parentIndex;
  }
  return undefined;
}

/**
 * The type-only role spelling released before #3531, pinned verbatim so `role=` keeps
 * accepting each node's historical spelling while the recorder still writes it. Never extended:
 * new vocabulary belongs in {@link resolveSnapshotRole}.
 */
export function legacySnapshotRoleSpelling(type: string): string {
  let normalized = type.replaceAll(/XCUIElementType/gi, '').toLowerCase();
  const isAndroidClass = isReleasedAndroidClass(type);
  if (normalized.includes('.')) {
    normalized = normalized
      .replace(/^android\.widget\./, '')
      .replace(/^android\.view\./, '')
      .replace(/^android\.webkit\./, '')
      .replace(/^androidx\./, '')
      .replace(/^com\.google\.android\./, '')
      .replace(/^com\.android\./, '');
    if (isAndroidClass && normalized.includes('.')) {
      normalized = normalized.slice(normalized.lastIndexOf('.') + 1);
    }
  }
  if (normalized === 'textview') return isAndroidClass ? 'text' : 'text-view';
  return (
    (Object.hasOwn(LEGACY_ROLE_LABELS, normalized) ? LEGACY_ROLE_LABELS[normalized] : undefined) ||
    normalized ||
    'element'
  );
}

function isReleasedAndroidClass(type: string): boolean {
  return (
    type.includes('.') &&
    (type.startsWith('android.') || type.startsWith('androidx.') || type.startsWith('com.'))
  );
}

const LEGACY_ROLE_LABELS: Readonly<Record<string, string>> = {
  application: 'application',
  navigationbar: 'navigation-bar',
  tabbar: 'tab-bar',
  button: 'button',
  imagebutton: 'button',
  link: 'link',
  cell: 'cell',
  statictext: 'text',
  checkedtextview: 'text',
  textbox: 'text-field',
  textfield: 'text-field',
  edittext: 'text-field',
  textarea: 'text-view',
  switch: 'switch',
  slider: 'slider',
  image: 'image',
  imageview: 'image',
  webview: 'webview',
  framelayout: 'group',
  linearlayout: 'group',
  relativelayout: 'group',
  constraintlayout: 'group',
  viewgroup: 'group',
  view: 'group',
  listview: 'list',
  recyclerview: 'list',
  collectionview: 'collection',
  searchfield: 'search',
  heading: 'heading',
  activityindicator: 'activity-indicator',
  progressindicator: 'progress-indicator',
  segmentedcontrol: 'segmented-control',
  group: 'group',
  window: 'window',
  checkbox: 'checkbox',
  radio: 'radio',
  menuitem: 'menu-item',
  toolbar: 'toolbar',
  scrollarea: 'scroll-area',
  scrollview: 'scroll-area',
  nestedscrollview: 'scroll-area',
  table: 'table',
};
