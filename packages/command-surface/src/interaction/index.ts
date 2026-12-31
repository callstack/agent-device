import type {
  ClickOptions,
  ElementTarget,
  FillOptions,
  FindOptions,
  FocusOptions,
  GetOptions,
  HoverOptions,
  IsOptions,
  LongPressOptions,
  PressOptions,
  ScrollOptions,
  SwipeOptions,
  TypeTextOptions,
} from '@agent-device/contracts/client';
import { SWIPE_PATTERNS } from '@agent-device/contracts/scroll-gesture';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import { readGesturePayload } from '@agent-device/gestures/gesture-payload-reader';
import { GESTURE_FLAGS_BY_KIND } from '@agent-device/gestures/gesture-normalization';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import {
  REPEATED_TOUCH_FLAGS,
  SELECTOR_SNAPSHOT_FLAGS,
} from '@agent-device/command-registry/flag-groups';
import { postActionObservationCliFlags } from '../post-action-observation-grammar.ts';
import type { JsonSchema } from '../command-contract.ts';
import {
  booleanSchema,
  constSchema,
  enumSchema,
  looseObjectSchema,
  nullableStringSchema,
  numberSchema,
  objectSchema,
  stringArraySchema,
  stringSchema,
  toClientInteractionTarget,
  toRepeatedOptions,
  toSelectorSnapshotOptions,
} from '../command-input.ts';
import { commonToClientOptions } from '../common-input-fields.ts';
import {
  defineCommandFacet,
  defineCommandFamilyFromFacets,
  defineParameterlessCommandFacet,
} from '../family/types.ts';
import { gestureCliReaders, gestureDaemonWriters } from './gesture.ts';
import { interactionCliReaders, interactionDaemonWriters } from './interactions.ts';
import {
  interactionCommandMetadata,
  type ClickInput,
  type FillInput,
  type GetInput,
  type HoverInput,
  type LongPressInput,
  type PressInput,
} from './metadata.ts';
import { selectorCliReaders, selectorDaemonWriters } from './selectors.ts';

// PostActionSurfaceChange (packages/contracts/src/interaction.ts) — the post-action capture
// describes a different surface than the pre-action baseline (#2438), so no same-surface
// comparison is presented across it.
export const postActionSurfaceChangeSchema: JsonSchema = objectSchema(
  {
    from: stringSchema('Surface the pre-action baseline described: a host bundle id, or app.'),
    to: stringSchema('Surface the post-action capture describes: a host bundle id, or app.'),
    disclosure: stringSchema('Agent-facing sentence explaining the surface transition.'),
  },
  ['from', 'to', 'disclosure'],
  'Present when an in-place system surface (web sign-in or Apple Pay sheet) was presented over the app, or left it.',
);

// InteractionEvidence (packages/contracts/src/interaction.ts) — opt-in `--verify` cheap
// post-condition evidence (#1047).
const interactionEvidenceSchema: JsonSchema = objectSchema(
  {
    foregroundApp: stringSchema('Foreground app bundle id or name, when the capture carries it.'),
    nodeCount: numberSchema('Node count in the post-action interactive-only capture.'),
    interactiveNodeCount: numberSchema('Subset of nodeCount the platform reports as hittable.'),
    digest: stringSchema('Order-independent digest of the post-action node multiset.'),
    changedFromBefore: booleanSchema(
      'Whether the post-action digest differs from the pre-action capture digest. false is evidence, not failure. Absent when no pre-action baseline was captured, so no comparison is claimed. With surfaceChange present, no digest comparison is made: it reports that surface transition.',
    ),
    surfaceChange: postActionSurfaceChangeSchema,
  },
  ['nodeCount', 'interactiveNodeCount', 'digest'],
);

const responseCostSchema: JsonSchema = objectSchema(
  {
    wallClockMs: numberSchema('Total wall-clock time for the request in milliseconds.'),
    runnerRoundTrips: numberSchema(
      'Number of real runner round-trips made while serving the request.',
    ),
    nodeCount: numberSchema(
      'Number of nodes in the original node tree when the response carries one.',
    ),
  },
  ['wallClockMs', 'runnerRoundTrips'],
);

// ResolutionDiagnosticEntry (packages/contracts/src/interaction.ts) — a disambiguation
// winner or losing alternative. Never a snapshot ref.
const resolutionDiagnosticEntrySchema: JsonSchema = objectSchema(
  {
    diagnosticRef: stringSchema(
      'Opaque non-@ diagnostic token. Never a snapshot ref: not issued via refsGeneration and cannot be pinned or reused as an @ref target. UTF-8 truncated to 256 bytes.',
    ),
    role: stringSchema('UTF-8 truncated to 256 bytes.'),
    label: stringSchema('UTF-8 truncated to 256 bytes.'),
  },
  ['diagnosticRef'],
);

// ResolutionDisclosure (packages/contracts/src/interaction.ts) — never ref-issuing;
// absent on paths where the guarantee is inapplicable (ADR 0012 decision 2).
// `alternatives` rides default/full levels only; the digest view omits it.
const resolutionDisclosureSchema: JsonSchema = {
  type: 'object',
  description:
    'Pre-action disclosure of how the acting path resolved its target. Absent when resolutionDisclosure is inapplicable for the path.',
  oneOf: [
    objectSchema(
      {
        source: constSchema('runtime'),
        phase: constSchema('pre-action'),
        kind: constSchema('unique'),
      },
      ['source', 'phase', 'kind'],
    ),
    objectSchema(
      {
        source: constSchema('runtime'),
        phase: constSchema('pre-action'),
        kind: constSchema('disambiguated'),
        matchCount: numberSchema('Total matches resolveSelectorChain found before disambiguation.'),
        winnerDiagnostic: resolutionDiagnosticEntrySchema,
        tiebreak: enumSchema(
          ['visible', 'deepest', 'smallest-area', 'structural-equivalence'],
          'The comparison that decided the winner.',
        ),
        alternatives: {
          type: 'array',
          description:
            'At most 5 losing candidates, document order. Present at default/full response levels and omitted in digest. The winner is never included.',
          items: resolutionDiagnosticEntrySchema,
        },
      },
      ['source', 'phase', 'kind', 'matchCount', 'winnerDiagnostic', 'tiebreak'],
    ),
    objectSchema(
      { source: constSchema('ref'), phase: constSchema('pre-action'), kind: constSchema('exact') },
      ['source', 'phase', 'kind'],
    ),
    objectSchema(
      {
        source: constSchema('ref'),
        phase: constSchema('pre-action'),
        kind: constSchema('label-fallback'),
      },
      ['source', 'phase', 'kind'],
    ),
    objectSchema({ source: constSchema('direct-ios'), kind: constSchema('not-observed') }, [
      'source',
      'kind',
    ]),
  ],
};

type InteractionExtra = {
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
};

const touchWarningReasonSchema = enumSchema(
  ['floating_bar_may_take_touch'],
  'Why a delivered touch may have missed its target.',
);

/**
 * Canonical interaction response data built by buildInteractionResponseData:
 * shared target/coordinate/evidence fields plus per-command extras. The runtime
 * result still has richer internal node/backend data; this schema documents the
 * JSON payload returned to clients.
 */
function interactionResponseDataSchema(extra: InteractionExtra = {}): JsonSchema {
  const extraProperties = extra.properties ?? {};
  const extraRequired = extra.required ?? [];
  return objectSchema(
    {
      targetKind: enumSchema(['point', 'ref', 'selector'], 'Resolved interaction target kind.'),
      x: numberSchema('Resolved interaction x coordinate when available.'),
      y: numberSchema('Resolved interaction y coordinate when available.'),
      referenceWidth: numberSchema('Reference frame width for visualizing the interaction point.'),
      referenceHeight: numberSchema(
        'Reference frame height for visualizing the interaction point.',
      ),
      ref: stringSchema('Snapshot ref without the @ prefix when the target was an @ref.'),
      selector: stringSchema('Selector expression when the target was a selector.'),
      selectorChain: stringArraySchema(),
      refLabel: stringSchema(),
      targetHittable: booleanSchema(),
      hint: stringSchema(),
      warning: stringSchema(),
      warningReason: touchWarningReasonSchema,
      message: stringSchema(),
      evidence: interactionEvidenceSchema,
      resolution: resolutionDisclosureSchema,
      cost: responseCostSchema,
      maestroNonHittableCoordinateFallbackAllowed: booleanSchema(
        'Whether the direct iOS Maestro coordinate fallback was allowed for this selector.',
      ),
      maestroNonHittableCoordinateFallbackUsed: booleanSchema(
        'Whether the direct iOS Maestro coordinate fallback was actually used.',
      ),
      maestroFallbackReason: constSchema('non-hittable-coordinate'),
      ...extraProperties,
    },
    ['targetKind', ...extraRequired],
  );
}

const tapInteractionResponseDataSchema = interactionResponseDataSchema({
  properties: {
    evidence: interactionEvidenceSchema,
    button: enumSchema(['secondary', 'middle']),
    count: numberSchema('Number of press/click repetitions.'),
    intervalMs: numberSchema(
      'Delay between repeated press/click actions, or between the keys of a comma-separated ref sequence.',
    ),
    holdMs: numberSchema('Hold duration for each action.'),
    jitterPx: numberSchema(
      'Deterministic per-axis coordinate jitter in pixels (each press offsets x and y by up to this amount).',
    ),
    doubleTap: booleanSchema('Whether the command requested a double-tap action.'),
    sequence: objectSchema(
      {
        pressed: numberSchema('How many keys of the plan were dispatched.'),
        refs: stringArraySchema('The planned refs in dispatch order, each with its @ prefix.'),
        points: {
          type: 'array',
          description: 'Where each dispatched key landed, in plan order.',
          items: objectSchema(
            {
              x: numberSchema(),
              y: numberSchema(),
            },
            ['x', 'y'],
          ),
        },
      },
      ['pressed', 'refs', 'points'],
      'Present when the command ran a multi-ref plan (press @e13,@e14,...): one action per key, in order.',
    ),
  },
});

const fillResponseProperties = {
  text: stringSchema('Text submitted to the field.'),
  delayMs: numberSchema('Delay between typed characters in milliseconds.'),
  evidence: interactionEvidenceSchema,
};

const fillVerificationTargetSchema = objectSchema(
  {
    resourceId: nullableStringSchema(
      'Identifier of the exact field that changed: Android resource id or Apple accessibility identifier.',
    ),
    className: nullableStringSchema(
      'Type of the exact field that changed: Android class name or Apple element type.',
    ),
    packageName: nullableStringSchema(
      'App that owns the exact field: Android package name or Apple bundle id.',
    ),
    rect: objectSchema(
      {
        x: numberSchema(),
        y: numberSchema(),
        width: numberSchema(),
        height: numberSchema(),
      },
      ['x', 'y', 'width', 'height'],
      'Screen-space rectangle of the exact field that changed.',
    ),
  },
  ['resourceId', 'className', 'packageName', 'rect'],
  'Target identity captured before fill and matched after fill.',
);

const confirmedFillResponseSchema: JsonSchema = {
  ...interactionResponseDataSchema({
    properties: fillResponseProperties,
    required: ['text'],
  }),
  // The public result contract omits verification evidence on an ordinary
  // confirmed fill. Keep this branch disjoint from the unconfirmed branch
  // without making the response strict to unrelated additive fields.
  not: objectSchema({}, ['verification']),
};

const unconfirmedFillResponseSchema = interactionResponseDataSchema({
  properties: {
    ...fillResponseProperties,
    verification: constSchema('unconfirmed'),
    requested: stringSchema('Literal text requested by the fill command.'),
    before: nullableStringSchema('Raw target text captured before the fill.'),
    after: nullableStringSchema('Raw target text captured after the fill.'),
    target: fillVerificationTargetSchema,
  },
  required: ['text', 'verification', 'requested', 'before', 'after', 'target'],
});

const gesturePointResponse = objectSchema({ x: numberSchema(), y: numberSchema() }, ['x', 'y']);
const gestureResponseProperties = {
  kind: stringSchema(),
  durationMs: numberSchema(),
  pointerCount: numberSchema(),
  from: gesturePointResponse,
  to: gesturePointResponse,
};
const gestureResponseRequired = Object.keys(gestureResponseProperties);

/**
 * This family's advertised MCP `outputSchema`s, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields such as `settle`/`cost` keep
 * validating. The registry adds `settle` to commands with the post-action observation trait.
 */
export const INTERACTION_COMMAND_OUTPUT_SCHEMAS = {
  voiceover: objectSchema(
    {
      enabled: booleanSchema('Whether VoiceOver is enabled.'),
      speech: stringSchema('Latest VoiceOver utterance on the device, when available.'),
    },
    ['enabled'],
  ),
  gesture: objectSchema(gestureResponseProperties, gestureResponseRequired),
  swipe: objectSchema(
    {
      ...gestureResponseProperties,
      count: numberSchema(),
      pauseMs: numberSchema(),
      pattern: enumSchema(SWIPE_PATTERNS),
    },
    [...gestureResponseRequired, 'count', 'pauseMs', 'pattern'],
  ),
  press: tapInteractionResponseDataSchema,
  click: tapInteractionResponseDataSchema,
  fill: {
    type: 'object',
    description:
      'Fill response. Target-bound unconfirmed evidence reports an observed value different from the requested text. It does not establish that formatting preserved the input; assert the expected value or resulting screen before continuing.',
    oneOf: [confirmedFillResponseSchema, unconfirmedFillResponseSchema],
  },
  longpress: interactionResponseDataSchema({
    properties: {
      durationMs: numberSchema(),
      gesture: constSchema('longpress'),
    },
  }),
  hover: interactionResponseDataSchema({
    properties: {
      gesture: constSchema('hover'),
    },
  }),
  find: objectSchema(
    {
      ref: stringSchema('Snapshot ref without the @ prefix when the find action returns one.'),
      refsGeneration: numberSchema('ADR 0014 ref frame epoch for read-only find actions.'),
      found: booleanSchema('Whether a wait/exists/read-only find satisfied its condition.'),
      waitedMs: numberSchema('Milliseconds waited for a read-only find condition.'),
      text: stringSchema('Text value returned by find get_text.'),
      node: looseObjectSchema('Snapshot node for find get_attrs/get_text.'),
      matches: {
        type: 'array',
        description: 'Every match for the read-only find list action (#1625): { ref, node } each.',
        items: looseObjectSchema('One listed match with its snapshot ref and node.'),
      },
      locator: stringSchema('Locator kind used for the find action.'),
      query: stringSchema('Query argument used for the find action.'),
      x: numberSchema('Resolved x coordinate for mutating find actions.'),
      y: numberSchema('Resolved y coordinate for mutating find actions.'),
      message: stringSchema('Diagnostic message for mutating find actions.'),
      targetHittable: booleanSchema(
        'false when the element a mutating find action touched reports hittable: false.',
      ),
      hint: stringSchema('Recovery hint that accompanies targetHittable: false.'),
      warning: stringSchema(),
      warningReason: touchWarningReasonSchema,
      warnings: stringArraySchema('Sentences about the screen the command read.'),
      targetActivation: looseObjectSchema(
        'iOS: the app was not in the foreground, so the command activated it first.',
      ),
      postGestureOutcome: looseObjectSchema(
        'The tree may not show the surface at rest: unsettled, no-effect, or loading.',
      ),
      cost: responseCostSchema,
    },
    [],
    'Daemon response data for the find command.',
  ),
} satisfies Pick<
  Record<keyof CommandResultMap, JsonSchema>,
  'press' | 'click' | 'fill' | 'longpress' | 'hover' | 'find' | 'voiceover'
> &
  Record<'gesture' | 'swipe', JsonSchema>;

/** The `.ad` preflight owns the same table, so `gesture pinch --count 3` is refused on both paths. */
const GESTURE_FLAGS_BY_ACTION: Readonly<Record<string, readonly FlagKey[]>> = GESTURE_FLAGS_BY_KIND;

const GESTURE_CLI_FLAGS: readonly FlagKey[] = [
  ...new Set(Object.values(GESTURE_FLAGS_BY_ACTION).flat()),
];

const interactionCliSchemas = {
  get: {
    usageOverride: 'get text|attrs <@ref|selector>',
    usageFlags: [],
    positionalArgs: ['subcommand', 'target'],
    allowsExtraPositionals: true,
    allowedFlags: [...SELECTOR_SNAPSHOT_FLAGS, 'record'],
  },
  find: {
    usageOverride: 'find <locator|text> [action] [value] [--first|--last]',
    usageFlags: [],
    positionalArgs: ['query', 'action?', 'value?'],
    allowsExtraPositionals: true,
    allowedFlags: ['snapshotDepth', 'snapshotRaw', 'findFirst', 'findLast', 'record'],
  },
  is: {
    positionalArgs: ['predicate', 'selector', 'value?'],
    allowsExtraPositionals: true,
    allowedFlags: [...SELECTOR_SNAPSHOT_FLAGS, 'record'],
  },
  click: {
    usageOverride: 'click <x y|@ref|@ref,...|selector>',
    usageFlags: [],
    positionalArgs: ['target'],
    allowsExtraPositionals: true,
    allowedFlags: [
      ...REPEATED_TOUCH_FLAGS,
      'clickButton',
      ...postActionObservationCliFlags('click'),
      ...SELECTOR_SNAPSHOT_FLAGS,
    ],
  },
  press: {
    usageOverride: 'press <x y|@ref|@ref,...|selector>',
    usageFlags: [],
    positionalArgs: ['targetOrX', 'y?'],
    allowsExtraPositionals: true,
    allowedFlags: [
      ...REPEATED_TOUCH_FLAGS,
      ...postActionObservationCliFlags('press'),
      ...SELECTOR_SNAPSHOT_FLAGS,
    ],
  },
  longpress: {
    usageOverride: 'longpress <x y|@ref|selector> [durationMs]',
    usageFlags: [],
    positionalArgs: ['targetOrX', 'yOrDurationMs?', 'durationMs?'],
    allowsExtraPositionals: true,
    allowedFlags: [...postActionObservationCliFlags('longpress'), ...SELECTOR_SNAPSHOT_FLAGS],
  },
  hover: {
    usageOverride: 'hover <x y|@ref|selector>',
    usageFlags: [],
    positionalArgs: ['targetOrX', 'y?'],
    allowsExtraPositionals: true,
    allowedFlags: [...postActionObservationCliFlags('hover'), ...SELECTOR_SNAPSHOT_FLAGS],
  },
  swipe: {
    positionalArgs: ['x1', 'y1', 'x2', 'y2'],
    // Arity is enforced by swipePayloadFromPositionals (assertGestureArity), so
    // an extra positional reaches that migration-hint error, not this schema's.
    allowsExtraPositionals: true,
    allowedFlags: [
      'count',
      'pauseMs',
      'pattern',
      'postGestureStabilization',
      ...postActionObservationCliFlags('swipe'),
    ],
  },
  gesture: {
    usageOverride: 'gesture <pan|fling|swipe|pinch|rotate|transform|tap|drag|path> ...',
    usageFlags: [],
    listUsageOverride: 'gesture <pan|fling|swipe|pinch|rotate|transform|tap|drag|path> ...',
    positionalArgs: ['pan|fling|swipe|pinch|rotate|transform|tap|drag|path', 'args?'],
    allowsExtraPositionals: true,
    allowedFlags: [...GESTURE_CLI_FLAGS, ...postActionObservationCliFlags('gesture')],
    flagsByAction: GESTURE_FLAGS_BY_ACTION,
  },
  focus: {
    positionalArgs: ['x', 'y'],
  },
  type: {
    positionalArgs: ['text'],
    allowsExtraPositionals: true,
    allowedFlags: ['delayMs'],
  },
  fill: {
    usageOverride:
      'fill <x> <y> <text> | fill <@ref|selector> <text> | fill <x y|@ref|selector> --text-stdin',
    usageFlags: [],
    positionalArgs: ['targetOrX', 'yOrText', 'text?'],
    allowsExtraPositionals: true,
    allowedFlags: [
      ...SELECTOR_SNAPSHOT_FLAGS,
      'delayMs',
      'recordAs',
      'textStdin',
      ...postActionObservationCliFlags('fill'),
    ],
  },
  scroll: {
    usageOverride: 'scroll <direction|top|bottom|refresh> [amount]',
    usageFlags: ['until', 'maxPasses', 'pixels', 'durationMs', 'settle'],
    positionalArgs: ['directionOrEdge', 'amount?'],
    allowedFlags: [
      'pixels',
      'durationMs',
      'until',
      'maxPasses',
      ...postActionObservationCliFlags('scroll'),
      'postGestureStabilization',
    ],
  },
} as const satisfies Record<string, CommandSchemaOverride>;

type InteractionCommandMetadata = (typeof interactionCommandMetadata)[number];
type InteractionCommandName = InteractionCommandMetadata['name'];

const tapTextSelectorHelp =
  'Boolean keys and valid key=value terms keep their selector meaning. Text with = or ||, a @ref shape, or two numbers (a point) is refused. Use text="..." to force a visible-text match.';

const clickCommandFacet = defineCommandFacet({
  name: 'click',
  effect: 'destructive',
  text: {
    summary: 'Click or tap a UI target',
    searchHint: 'press button link web mouse',
    cliDetail: `Use one argument for visible text, for example click "Sign in". ${tapTextSelectorHelp} A comma-separated ref sequence follows the press form: click @e13,@e14 clicks each key in order as one command, with press's plan contract. See press for the plan semantics and recovery fields. Script recording refuses the sequence form: record one click per key.`,
  },
  metadata: metadata('click'),
  run: (client, input) => client.interactions.click(toClickOptions(input)),
  cliSchema: interactionCliSchemas.click,
  cliReader: interactionCliReaders.click,
  daemonWriter: interactionDaemonWriters.click,
});

const pressCommandFacet = defineCommandFacet({
  name: 'press',
  effect: 'destructive',
  text: {
    summary: 'Short-press a UI target',
    searchHint: 'click touch button',
    cliDetail: `Use one argument for visible text, for example press "Sign in". ${tapTextSelectorHelp} The hold duration is positional on longpress, not press --hold-ms. A comma-separated ref plan (press @e13,@e14,@e15,@e16; 2 to 16 refs, repeats allowed) resolves and admits every key against the current frame, then dispatches the admitted points: key 1 expires the frame, later keys dispatch where the snapshot showed them; a later refusal carries details.dispatchedSteps, details.refPlanKey, and details.refPlanPending, and sequence.points holds the dispatched points. --interval-ms sleeps between keys; --count, --hold-ms, --jitter-px, and --double-tap apply to every key; the response ref is the first key. Recording refuses the plan. On native-only iPhone simulators, coordinate taps require a named receiver in the foreground app. Repeats stop if the receiver changes. Use a single selector or ref tap for web and system targets. Native-only simulators require one ref per command.`,
  },
  metadata: metadata('press'),
  run: (client, input) => client.interactions.press(toPressOptions(input)),
  cliSchema: interactionCliSchemas.press,
  cliReader: interactionCliReaders.press,
  daemonWriter: interactionDaemonWriters.press,
});

const fillCommandFacet = defineCommandFacet({
  name: 'fill',
  effect: 'destructive',
  text: {
    summary: 'Replace text in a UI input',
    searchHint: 'enter form textbox',
    cliDetail:
      'Every positional after an @ref is the replacement text, so fill @e57 good morning enters "good morning"; quote the text when the shell must preserve exact whitespace. Clear a field with an empty text argument: fill @e57 "" (the argument must be present — fill @e57 alone is a missing argument, not a clear). When visible label text also matches a non-input element, constrain the target with editable=true, for example fill \'label="Email" editable=true\' "qa@example.com". To keep a secret out of argv, omit the text and pipe it in: printf %s "$PASSWORD" | fill @e57 --text-stdin (max 64 KiB, one trailing newline removed). In experimental native-only iOS Simulator sessions, use a unique field ID or a labelled WebKit text field. For multiline WebKit editors, omit --delay-ms. Keep the field visible. Identified native text views and labelled multiline WebKit editors accept LF line breaks. Secure fill accepts printable ASCII and checks only the mask length and caret. On web, a coordinate fill selects the clicked field in the page and refuses with COMMAND_FAILED and details.reason text_entry_focus_not_observed, before it sends any text or key, when the click did not reach an editable text field it can reach: a read-only, disabled, date, checkbox, or select control, a field in a cross-origin frame, a sandboxed frame without allow-same-origin, or a closed shadow root, or a click that missed. The click has already landed, so run snapshot -i again and fill the field it reports by ref (fill @e2 text); a selector fill reaches the same coordinate path and hits the same limits.',
  },
  metadata: metadata('fill'),
  run: (client, input) => client.interactions.fill(toFillOptions(input)),
  cliSchema: interactionCliSchemas.fill,
  cliReader: interactionCliReaders.fill,
  daemonWriter: interactionDaemonWriters.fill,
});

const longPressCommandFacet = defineCommandFacet({
  name: 'longpress',
  effect: 'destructive',
  text: {
    summary: 'Hold a UI target to open a context menu',
    searchHint: 'long press',
    cliDetail: `Use one argument for visible text, for example longpress "Sign in" 800. ${tapTextSelectorHelp} Duration is positional, for example longpress @e12 800 or longpress 300 500 800. In experimental native-only iOS Simulator sessions, target a unique accessibility ID by selector or ref and use 1 to 10000 ms (default 800).`,
  },
  metadata: metadata('longpress'),
  run: (client, input) => client.interactions.longPress(toLongPressOptions(input)),
  cliSchema: interactionCliSchemas.longpress,
  cliReader: interactionCliReaders.longpress,
  daemonWriter: interactionDaemonWriters.longpress,
});

const hoverCommandFacet = defineCommandFacet({
  name: 'hover',
  effect: 'write',
  text: {
    summary: 'Hover the pointer over a UI target (web only)',
    searchHint: 'mouse menu',
    cliDetail:
      'The pointer stays where hover left it: read the revealed UI (--settle or snapshot -i) and act on it before another click or hover moves the pointer away.',
  },
  metadata: metadata('hover'),
  run: (client, input) => client.interactions.hover(toHoverOptions(input)),
  cliSchema: interactionCliSchemas.hover,
  cliReader: interactionCliReaders.hover,
  daemonWriter: interactionDaemonWriters.hover,
});

const swipeCommandFacet = defineCommandFacet({
  name: 'swipe',
  effect: 'write',
  text: {
    summary: 'Fling between coordinates',
    searchHint: 'flick slide carousel page',
    cliDetail:
      'In experimental native-only iPhone sessions, hide the keyboard and stay inside the app. A horizontal swipe within one row of a vertical iOS list can select that row. Use gesture pan <x> <y> <dx> <dy> [durationMs] for a controlled scroll, scroll <direction> --until <selector> for a target, or gesture drag @src @dst for a held move. Use --settle to wait for the UI to go quiet after the last repetition and compare with the last observed tree. The first read after a swipe waits for two captures to agree. --no-post-gesture-stabilization skips that wait for a caller whose own polling verifies the screen.',
  },
  metadata: metadata('swipe'),
  run: (client, input) => client.interactions.swipe(input as SwipeOptions),
  cliSchema: interactionCliSchemas.swipe,
  cliReader: interactionCliReaders.swipe,
  daemonWriter: interactionDaemonWriters.swipe,
});

const focusCommandFacet = defineCommandFacet({
  name: 'focus',
  effect: 'write',
  text: {
    summary: 'Focus input at screen coordinates',
    cliDetail:
      'On native-only iPhone simulators, use a point inside a uniquely identified app text field.',
    searchHint: 'field cursor',
  },
  metadata: metadata('focus'),
  run: (client, input) => client.interactions.focus(input as FocusOptions),
  cliSchema: interactionCliSchemas.focus,
  cliReader: interactionCliReaders.focus,
  daemonWriter: interactionDaemonWriters.focus,
});

const typeCommandFacet = defineCommandFacet({
  name: 'type',
  effect: 'destructive',
  text: {
    summary: 'Append text to the focused input',
    searchHint: 'keys keyboard',
    cliDetail:
      'On an iOS simulator, type appends text to the focused reply field in an expanded notification. Press Send separately. If type detects an expanded notification but cannot confirm reply focus, it stops without typing or activating the app. On iOS, an empty read-back after an append returns TEXT_INPUT_COMMIT_NOT_OBSERVED. The app may have consumed and cleared the input, or the entry may have been dropped. Text equal to the placeholder can also read back as empty. Inspect the resulting screen before entering more text.',
  },
  metadata: metadata('type'),
  run: (client, input) => client.interactions.type(input as TypeTextOptions),
  cliSchema: interactionCliSchemas.type,
  cliReader: interactionCliReaders.type,
  daemonWriter: interactionDaemonWriters.type,
});

const scrollCommandFacet = defineCommandFacet({
  name: 'scroll',
  effect: 'write',
  text: {
    summary: 'Scroll in a direction or to an edge',
    searchHint: 'swipe list reload',
    cliDetail:
      'scroll refresh is pull-to-refresh: one slow pull down. On Android and iOS, it starts inside the scroll container when the current snapshot identifies one. It refuses with reason scroll_refresh_not_at_top when content is hidden above, so run scroll top first. On touch platforms, a directional scroll moves its start out of the outer 20% of its axis, where bottom bars sit, when the edge padding and the container leave room; when an up or down scroll then moves nothing from a start on an element over the list, scroll_no_progress names that element. A caller that verifies the screen by polling can add --no-post-gesture-stabilization. The scroll then returns right after its gesture, with no movement field and no scroll_no_progress refusal, and the next read skips the stabilization wait. With --settle the settle observation already reports the outcome, and the option removes the same wait from its first capture. On watchOS, scroll turns the Digital Crown: up and down only, and the amount is a fraction of the screen height. Use swipe for horizontal pages.',
  },
  metadata: metadata('scroll'),
  run: (client, input) => client.interactions.scroll(input as ScrollOptions),
  cliSchema: interactionCliSchemas.scroll,
  cliReader: interactionCliReaders.scroll,
  daemonWriter: interactionDaemonWriters.scroll,
});

const getCommandFacet = defineCommandFacet({
  name: 'get',
  effect: 'write',
  text: {
    summary: 'Read element text or attributes',
    searchHint: 'value label',
    cliDetail:
      'get text answers when every match shows the same complete, non-empty text and refuses with AMBIGUOUS_MATCH otherwise. It refuses a node marked textClipped with reason text_clipped: Android snapshots keep only a prefix of very long text.',
  },
  metadata: metadata('get'),
  run: (client, input) => client.interactions.get(toGetOptions(input)),
  cliSchema: interactionCliSchemas.get,
  cliReader: interactionCliReaders.get,
  daemonWriter: interactionDaemonWriters.get,
});

const isCommandFacet = defineCommandFacet({
  name: 'is',
  effect: 'write',
  text: {
    summary: 'Check a UI predicate on a selector',
    searchHint: 'assert enabled',
    cliDetail:
      'is text compares the same text that get text prints. Several matches are accepted only when they all show the same complete, non-empty text; otherwise it refuses with AMBIGUOUS_MATCH. It refuses a node marked textClipped with reason text_clipped: a clipped prefix cannot prove the full value.',
  },
  metadata: metadata('is'),
  run: (client, input) => client.interactions.is(input as IsOptions),
  cliSchema: interactionCliSchemas.is,
  cliReader: selectorCliReaders.is,
  daemonWriter: selectorDaemonWriters.is,
});

const findCommandFacet = defineCommandFacet({
  name: 'find',
  effect: 'destructive',
  text: {
    summary: 'Find an element and act',
    searchHint: 'search locate',
    cliDetail:
      'Only fill and type take free-form text after the action. Use get text, get attrs, or wait [timeoutMs]. Extra arguments are refused before dispatch.',
  },
  metadata: metadata('find'),
  run: (client, input) => client.interactions.find(input as FindOptions),
  cliSchema: interactionCliSchemas.find,
  cliReader: selectorCliReaders.find,
  daemonWriter: selectorDaemonWriters.find,
});

const voiceOverCommandFacet = defineParameterlessCommandFacet({
  name: 'voiceover',
  effect: 'read',
  description:
    'Read the VoiceOver state and latest utterance in an open iOS or iPadOS 27 or later session served by the Apple runner.',
  text: {
    summary: 'Read VoiceOver state and speech',
    searchHint: 'accessibility a11y screen reader',
    cliDetail:
      'Use an app in the foreground without a system prompt. If VoiceOver is off, enable it in Settings > Accessibility > VoiceOver. To move focus, use keyboard press right or left with --modifiers control,option. On physical devices, use keyboard press space with the same modifiers to activate the focused element. If speech has not caught up, run agent-device voiceover --json again without sending another key.',
  },
  run: (client, input) => client.command.voiceover(input),
});

const gestureCommandFacet = defineCommandFacet({
  name: 'gesture',
  effect: 'destructive',
  text: {
    summary: 'Run pan, fling, swipe, pinch, rotate, transform, tap, drag, or path',
    searchHint: 'reorder zoom multi-touch',
    cliDetail:
      'In experimental native-only iPhone sessions, hide the keyboard and stay inside the app. Use one or two fingers for pan and two to five for tap. Pinch, rotate and transform use two fingers. Edge gestures are unavailable. Argument shapes: pan <x> <y> <dx> <dy> [durationMs], fling <up|down|left|right> <x> <y> [distance], swipe <left|right|left-edge|right-edge|split-view-left|split-view-right|split-view-exit>, pinch <scale> [x y | @ref|selector] (centered on the screen when neither is given), rotate <degrees> [x] [y], transform <x> <y> <dx> <dy> <scale> <degrees> [durationMs], tap <x1> <y1> <x2> <y2> [... <x5> <y5>] [--hold-ms <ms>] [--count <n>] [--pause-ms <ms>], drag <source-selector|pinned-ref> <destination-selector|pinned-ref> [sourceHoldMs] [moveMs] [destinationHoldMs], or path \'<json>\' with durationMs and 2 to 256 samples of {offsetMs, point}; drag holds the source down first (800 ms by default) before moving, which is what engages a reorder handle. For command plans, output only command lines. Android transform verification should use all app-observable effects, for example wait text "pan changed yes", wait text "pinch changed yes", and wait text "rotate changed yes", not exact transform values. Use --settle to wait for the UI to go quiet after the last repetition and compare with the last observed tree. gesture swipe accepts --no-post-gesture-stabilization to skip the stabilization wait before the next read, for a caller whose own polling verifies the screen.',
  },
  metadata: metadata('gesture'),
  run: (client, input) =>
    client.interactions.gesture({
      ...readGesturePayload(input),
      ...commonToClientOptions(input),
      ...(input.settle !== undefined ||
      input.settleQuietMs !== undefined ||
      input.timeoutMs !== undefined
        ? toSettleOptions(input)
        : undefined),
      ...(input.postGestureStabilization === false ? { postGestureStabilization: false } : {}),
    }),
  cliSchema: interactionCliSchemas.gesture,
  cliReader: gestureCliReaders.gesture,
  daemonWriter: gestureDaemonWriters.gesture,
});

export const interactionCommandFamily = defineCommandFamilyFromFacets({
  name: 'interaction',
  clientSurface: false,
  commands: [
    clickCommandFacet,
    pressCommandFacet,
    fillCommandFacet,
    longPressCommandFacet,
    hoverCommandFacet,
    swipeCommandFacet,
    focusCommandFacet,
    typeCommandFacet,
    scrollCommandFacet,
    getCommandFacet,
    isCommandFacet,
    findCommandFacet,
    voiceOverCommandFacet,
    gestureCommandFacet,
  ],
});

function metadata<TName extends InteractionCommandName>(
  name: TName,
): Extract<InteractionCommandMetadata, { name: TName }> {
  const definition = interactionCommandMetadata.find((item) => item.name === name);
  if (!definition) throw new Error(`Missing interaction command metadata for ${name}`);
  return definition as Extract<InteractionCommandMetadata, { name: TName }>;
}

function toClickOptions(input: ClickInput): ClickOptions {
  return { ...toPressOptions(input), button: input.button };
}

function toPressOptions(input: PressInput): PressOptions {
  return {
    ...commonToClientOptions(input),
    ...toClientInteractionTarget(input),
    ...toSelectorSnapshotOptions(input),
    ...toRepeatedOptions(input),
    verify: input.verify,
    ...toSettleOptions(input),
  };
}

function toFillOptions(input: FillInput): FillOptions {
  return {
    ...commonToClientOptions(input),
    ...toClientInteractionTarget(input),
    ...toSelectorSnapshotOptions(input),
    text: input.text,
    delayMs: input.delayMs,
    recordAs: input.recordAs,
    textStdin: input.textStdin,
    verify: input.verify,
    ...toSettleOptions(input),
  };
}

function toLongPressOptions(input: LongPressInput): LongPressOptions {
  return {
    ...commonToClientOptions(input),
    ...toClientInteractionTarget(input),
    ...toSelectorSnapshotOptions(input),
    durationMs: input.durationMs,
    ...toSettleOptions(input),
  };
}

function toHoverOptions(input: HoverInput): HoverOptions {
  return {
    ...commonToClientOptions(input),
    ...toClientInteractionTarget(input),
    ...toSelectorSnapshotOptions(input),
    ...toSettleOptions(input),
  };
}

function toSettleOptions(input: {
  settle?: boolean;
  settleQuietMs?: number;
  timeoutMs?: number;
}): Pick<PressOptions, 'settle' | 'settleQuietMs' | 'timeoutMs'> {
  return {
    settle: input.settle,
    settleQuietMs: input.settleQuietMs,
    timeoutMs: input.timeoutMs,
  };
}

function toGetOptions(input: GetInput): GetOptions {
  return {
    ...commonToClientOptions(input),
    ...toClientInteractionTarget<ElementTarget>(input),
    ...toSelectorSnapshotOptions(input),
    format: input.format,
    // `--record` is scoped (ADR 0012 decision 6 amendment), so it does NOT ride
    // the common seam and each observation-capable projection forwards it
    // explicitly. `is`/`find`/`snapshot` pass their whole input through, so
    // `get` — the one that rebuilds its options object — is the only place this
    // is needed. Without it `get --record` parses, reaches the reader, survives
    // `readInput`, and is then dropped here (#1303 regression, same re-projection
    // cause as the `--no-record` gap this change fixes).
    record: input.record,
  };
}
