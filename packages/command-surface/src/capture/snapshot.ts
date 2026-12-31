import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { SNAPSHOT_BACKEND_CAPABILITIES } from '@agent-device/capture-kit/snapshot-quality-backend-capabilities';
import {
  SNAPSHOT_COMMAND_OPTION_KEYS,
  snapshotOptionsFromFlags,
} from '@agent-device/kernel/snapshot';
import { SNAPSHOT_FLAGS } from '@agent-device/command-registry/flag-groups';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import {
  booleanField,
  enumSchema,
  integerField,
  snapshotDepthField,
  numberSchema,
  objectSchema,
  optionField,
  stringArraySchema,
  stringField,
  stringSchema,
} from '../command-input.ts';
import type { JsonSchema } from '../command-contract.ts';
import {
  commonInputFromFlags,
  direct,
  observationRecordInputFromFlags,
} from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet, defineParameterlessCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const SNAPSHOT_COMMAND_NAME = 'snapshot';

const snapshotCommandDescription =
  'Capture the accessibility tree or compare it with the previous session baseline. Use refs for actions and interactiveOnly for actionable nodes. After settle, snapshot only if the diff lacks the next target or the UI did not settle.';

const snapshotBackendCapabilityHelp = Object.entries(SNAPSHOT_BACKEND_CAPABILITIES)
  .map(([backend, capability]) => {
    const gaps = capability.knownGaps.map((gap) => `known gap ${gap}`);
    return `${backend}: hittable=${capability.hittable}, regular-depth=${capability.regularDepth}, deep-extension=${capability.deepExtension}, depth-ladder=${capability.depthLadder}${gaps.length > 0 ? `, ${gaps.join(', ')}` : ''}`;
  })
  .join('; ');

const snapshotCommandMetadata = defineFieldCommandMetadata(
  SNAPSHOT_COMMAND_NAME,
  snapshotCommandDescription,
  {
    interactiveOnly: booleanField(),
    depth: snapshotDepthField(),
    scope: stringField(),
    raw: booleanField(),
    customActions: optionField('snapshotCustomActions'),
    observeOnly: optionField('snapshotObserveOnly'),
    forceFull: booleanField(),
    timeoutMs: integerField('Maximum wall-clock time for the snapshot command.'),
    // #1271 stage 2: `snapshot` is observation-only, so a repair-armed heal
    // excludes an out-of-band one by default (ADR 0012 amendment). Exposed
    // here so the Node SDK's typed options and the MCP tool schema can set
    // both flags, mirroring `--no-record`/`--record` on the CLI.
    noRecord: booleanField('Do not record this action.'),
    record: booleanField(
      'Force-record this out-of-band observation into a repair-armed heal (mutually exclusive with noRecord). Authored replay steps are recorded automatically and never need this.',
    ),
  },
);

const snapshotCliSchema = {
  allowedFlags: [
    'snapshotDiff',
    ...SNAPSHOT_FLAGS,
    'snapshotCustomActions',
    'snapshotObserveOnly',
    'snapshotForceFull',
    'timeoutMs',
    'record',
  ],
} as const;

export const snapshotCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  ...observationRecordInputFromFlags(flags),
  ...snapshotOptionsFromFlags(flags, SNAPSHOT_COMMAND_OPTION_KEYS),
  timeoutMs: flags.timeoutMs,
});

const snapshotDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.snapshot);

export const snapshotCommandFacet = defineCommandFacet({
  name: SNAPSHOT_COMMAND_NAME,
  effect: 'write',
  text: {
    summary: 'Capture or diff the accessibility tree',
    searchHint: 'inspect screen hierarchy',
    cliDetail: `On a local iOS or iPadOS simulator, a snapshot with no app session attaches to the app already on screen when the host proves that app owns the whole screen for the entire read; the output names it (Attached: <bundle id>, attachedAppBundleId in --json) and the session then targets it. It never launches or activates an app. It refuses as before (SESSION_NOT_FOUND, ios_app_session_required) on Home, under a system alert or sheet, when the screen holds content the bridge cannot read, such as web content, and on physical, remote, or provider devices; while an app is still launching it either refuses or attaches once the app owns the screen. To save a script, arm recording first with an app-less open --save-script; the saved script then starts with an open of the attached app. Scoped output (--scope) renders every returned ref with its ref generation pin (@eN-s<refsGeneration>) and one Refs generation line, so a pasted ref targets the ref frame that issued it; --json keeps plain refs plus the response-level refsGeneration, and --raw keeps byte-for-byte output. On TV web apps, coveredBy.kind in --json matches the kind of the covering element when it appears in the snapshot. If the element is omitted, the page hit test supplies its description. Regular Android ADB snapshots clip app rectangles outside measured status and navigation bars, including launcher-owned navigation; fully covered content is omitted and --raw retains reported bounds. On Android, --raw --json includes importantForAccessibility when the helper reports it. A false value can describe a layout container with accessible children. Ref and selector taps honor measured visible bounds even for refs from raw snapshots. Regular iOS snapshots clip overflowing elements to their visible area and omit fully outside elements. On the iOS Simulator, a control behind a full-screen presentation without a dimming view can still appear in snapshot -i --json with hittable: true. Use a screenshot to check whether the control is visible. In a regular (non-raw) snapshot, a listed element whose frame has no area is marked [unmeasured]: nothing confirms it is on screen. If it is inside scrollable content, reach it with scroll <direction> --until <selector> before acting on it. On an iOS device that serves keyboard enter, snapshot text replaces the software keyboard's keys and input-assistant chrome with one notice, which names the area the keyboard covers when the capture measured it. On iOS XCTest, with a known display frame, snapshot --json reports keyboard.kind as absent for off-screen keyboards unless their shortcut bar remains visible. On an Android device that serves keyboard enter and keyboard dismiss, snapshot text replaces every node of the input method window the same way; status bar, navigation bar, and app nodes stay. Elsewhere, and in diff output, every key stays listed, and --json and --raw always keep every keyboard node. --json reports clipping counts in snapshotQualityNotes with code regular-geometry-clipped; --raw retains reported frames. --observe-only returns the current Android ADB screen with geometry but no refs or refsGeneration, preserves session baselines, and publishes no session. On local iOS and iPadOS, it retains refs while an already-ready compatible runner reads the session app without activation or foreground repair, refuses unavailable observation or a readable system alert over the app, and reports XCUIApplication state rather than verified foreground ownership (#2696). Regular targetActivation disclosure stays unchanged (#2682, #2694). Repeated equivalent unfiltered Android snapshots return a compact unchanged acknowledgement. Use --force-full to re-emit the tree; --json and --raw retain full output. Android Appium JSON snapshots publish a display viewport only when measurements before and after the tree agree, independent of tree extent or keyboard content resizing. On Android, JSON value carries field content rather than static labels; saved selectors and replay scripts using value= for static labels must use label= instead; a reported showing hint means value is empty, and text equal to the placeholder is preserved when hint state is unknown. HarmonyOS reads the on-screen keyboard's own system window and publishes the keyboard field of --json output: the field is visibility-only — visible or hidden per the keyboard window's z-order column; a failed probe, an unreadable or conflicting z-order, or a table without the panel publishes unmeasurable, never a guessed band. When an iOS snapshot reports a screen viewport, inspect rects with snapshot -i --json and press the intended control's center, then verify with diff snapshot -i or snapshot --diff. When a fallback cannot establish the screen origin, viewport is omitted and coordinate-derived element actions refuse with window-origin-unknown before input; the snapshot may warn about the unavailable origin. Use a plain screenshot to choose screen coordinates. --actions names the affordances an element merged away (iOS UIAccessibilityCustomAction, React Native accessibilityActions), so a card whose reply or options controls are not separate elements still lists them. The names are for planning, not invocation: no API triggers them, so reach the affordance through the element detail screen, through the same control exposed as a labeled element elsewhere, or by coordinates from its rect. An empty text field with no label or value prints its hint as [placeholder:"..."]; label=, text= and find do not match that hint. iOS backend capability contract: ${snapshotBackendCapabilityHelp}. On HarmonyOS, a plain Button or Text leaf uses its caption as the structured label when it has no accessibility description. Editable and secure values are excluded. A caption used to label a nearby control stays on that control. On physical iOS devices, when no system alert answers and a full-screen SpringBoard overlay covers the session app, snapshot keeps the app tree and warns with a prompt to run open --surface springboard; simulators skip this probe and use open --surface springboard directly. In experimental native-only simulator mode, SpringBoard must be in front. Press a visible Home or Dock icon by selector or an app switcher card by its full scene ID. Verified WebKit pages support single presses on buttons, links and labelled text fields.`,
  },
  metadata: snapshotCommandMetadata,
  run: (client, input) => client.capture.snapshot(input),
  cliSchema: snapshotCliSchema,
  cliReader: snapshotCliReader,
  daemonWriter: snapshotDaemonWriter,
});

const AUDIT_COMMAND_NAME = 'audit';

/**
 * This family's advertised MCP `outputSchema`, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict: additive response fields keep
 * validating.
 */
export const AUDIT_COMMAND_OUTPUT_SCHEMAS = {
  // packages/contracts/src/audit.ts
  audit: objectSchema(
    {
      findings: {
        type: 'array',
        items: {
          oneOf: [
            objectSchema(
              {
                kind: enumSchema([
                  'small-target',
                  'missing-name',
                  'ambiguous-name',
                  'covered-control',
                ]),
                severity: enumSchema(['warning', 'observation']),
                ref: stringSchema('Plain ref, usable in the frame this audit published.'),
                rect: objectSchema(
                  {
                    x: numberSchema(),
                    y: numberSchema(),
                    width: numberSchema(),
                    height: numberSchema(),
                  },
                  ['x', 'y', 'width', 'height'],
                ),
                role: stringSchema(),
                label: stringSchema(),
                identifier: stringSchema(),
                detail: {
                  oneOf: [
                    // A `small-target` detail.
                    objectSchema(
                      {
                        unit: enumSchema(['pt', 'dp']),
                        width: numberSchema(),
                        height: numberSchema(),
                        recommendedSize: numberSchema(),
                      },
                      ['unit', 'width', 'height', 'recommendedSize'],
                    ),
                    // An `ambiguous-name` detail.
                    objectSchema({ name: stringSchema(), count: numberSchema() }, [
                      'name',
                      'count',
                    ]),
                  ],
                },
              },
              ['kind', 'severity', 'ref', 'role'],
            ),
            objectSchema(
              {
                ref: stringSchema(),
                role: stringSchema(),
                label: stringSchema(),
                source: enumSchema(['native']),
                kind: enumSchema(['native']),
                severity: enumSchema(['warning']),
                platform: enumSchema(['ios', 'android']),
                auditType: stringSchema(),
                description: stringSchema(),
                rect: objectSchema(
                  {
                    x: numberSchema(),
                    y: numberSchema(),
                    width: numberSchema(),
                    height: numberSchema(),
                  },
                  ['x', 'y', 'width', 'height'],
                ),
              },
              ['source', 'kind', 'severity', 'platform', 'auditType', 'description'],
            ),
          ],
        },
      },
      screenReaderOrder: objectSchema(
        {
          estimatedFrom: enumSchema(
            ['talkback-16.2'],
            "Estimated from a port of TalkBack 16.2's rules, not observed.",
          ),
          windows: {
            type: 'array',
            items: objectSchema(
              {
                refs: {
                  type: 'array',
                  items: stringSchema('Plain ref, usable in the frame this audit published.'),
                },
                omittedStops: numberSchema('Stops with no node in the snapshot.'),
              },
              ['refs'],
            ),
          },
        },
        ['estimatedFrom', 'windows'],
      ),
      guidance: objectSchema(
        {
          'small-target': stringSchema(),
          'missing-name': stringSchema(),
          'ambiguous-name': stringSchema(),
          'covered-control': stringSchema(),
        },
        [],
      ),
      checks: objectSchema(
        {
          snapshot: enumSchema(
            ['complete', 'partial', 'unknown'],
            'unknown: the capture cannot report truncation, so controls may be missing.',
          ),
        },
        ['snapshot'],
      ),
      limitations: stringArraySchema(),
      refsGeneration: numberSchema(
        'Present only with refs: pair each ref with it (@eN-sG) before a mutation.',
      ),
      warnings: stringArraySchema(),
    },
    ['findings', 'guidance', 'checks', 'limitations'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'audit'>;

const auditCommandDescription =
  'Report advisory accessibility findings from one fresh capture of the current screen: touch targets below the platform recommendation, controls without an accessible name, controls of one role that share one accessible name, and covered controls. On Android, it also estimates the TalkBack swipe order of each app window. Each finding shows its role. On Android, a node the capture reports as clickable or long-clickable with no control role is evaluated as a control too. Missing-name findings omit rejected labels and can show the captured identifier. Other findings include the captured label when available. Guidance follows once per finding kind. Covered controls remain findings inside scroll containers, except a control or row a persistent bar covers when scrolling can reveal it. UIKit sheet grabbers are exempt from size and name checks. Direct items of recognized native iOS bars skip size checks and keep name checks. Custom bar children and nested app content remain subject to size checks. Findings are review prompts, not failures, and the audit changes nothing on the device.';

export const auditCommandFacet = defineParameterlessCommandFacet({
  name: AUDIT_COMMAND_NAME,
  effect: 'write',
  description: auditCommandDescription,
  text: {
    summary: 'Report advisory accessibility findings',
    searchHint: 'a11y lint voiceover',
    cliDetail:
      'Findings are a partial ref publication, like find: the text prints each ref pinned (@eN-sG), and a plain ref from before the audit stays refused after the frame expires. An audit that returns no ref changes no ref state. Target size is checked on iOS in points (44) and on Android in dp (48, from the captured display density); other targets report a limitation instead. Duplicate wrapper controls collapse only when a control is the sole child of a control with the same role; a clickable Android container whose only actionable descendant is already a control reports that control once, for each finding kind the container reports itself. An Android role-less touchable reports under role `clickable`, a role the snapshot itself never shows, and joins the shared-name check only with a name of its own: one named only by its descendants is excluded, because TalkBack announces it by joining their text. A name two or more controls of one role share is reported once per control, ignoring case and surrounding whitespace; controls of different roles may share a name. On iOS 17+ targets served by XCTest, the audit adds Apple contrast, element detection, hit region, description, and trait checks; it leaves out a hit region that small-target already reports. A unique frame match includes a ref, role, and name. Report findings without a rect without acting on an element. On Android, screenReaderOrder lists the refs a TalkBack swipe is estimated to visit, per app window, from a port of the TalkBack 16.2 traversal and focus rules: it is not observed, and it leaves out auto-scroll, scrolling past the screen, the order across windows, and web content. A stop the snapshot hides is listed by its first presented descendant that is not a stop itself; omittedStops counts stops with no node in the snapshot. iOS reports no order.',
  },
  run: (client, input) => client.capture.audit(input),
});
