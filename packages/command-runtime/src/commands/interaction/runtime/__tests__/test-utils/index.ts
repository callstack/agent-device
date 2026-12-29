import type { AgentDeviceBackend, BackendSnapshotResult } from '@agent-device/contracts/backend';
import { annotateCoveredSnapshotNodes } from '@agent-device/capture-kit/snapshot-occlusion';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { createAgentDevice } from '../../../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type { CommandSessionStore } from '@agent-device/contracts/runtime-contract';
import { ref } from '../../selector-read-utils.ts';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import {
  RN_TEXT_ECHO_DISTINCT_SUBTREE_NODES,
  RN_TEXT_ECHO_NODES,
  RN_TEXT_ECHO_OFFSET_RECT_NODES,
  UNVERIFIED_HITTABILITY_WRAPPER_CHAIN_NODES,
} from '@agent-device/test-kit';
import { createMemorySessionStore } from '../../../../../command-runtime/runtime-factory.ts';

export function selectorSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      value: 'Continue',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      hittable: true,
    },
  ]);
}

export function dragTargetSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'View',
      identifier: 'drag-source',
      label: 'Drag source',
      rect: { x: 20, y: 100, width: 120, height: 60 },
      hittable: true,
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'View',
      identifier: 'drop-target',
      label: 'Drop target',
      rect: { x: 220, y: 400, width: 140, height: 80 },
      hittable: true,
    },
  ]);
}

// Closed-drawer shape shared by the native-ref preflight tests: the only
// interactive node (@e2) sits fully left of the Application viewport.
export function offscreenDrawerSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
      hittable: true,
    },
    {
      index: 1,
      depth: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Explore',
      rect: { x: -320, y: 240, width: 300, height: 50 },
      hittable: true,
    },
  ]);
}

export function fillableSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'XCUIElementTypeTextField',
      label: 'Email',
      rect: { x: 20, y: 10, width: 60, height: 40 },
      hittable: true,
    },
  ]);
}

export function iosTabBarSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'XCUIElementTypeApplication',
      label: 'TabRepro',
      rect: { x: 0, y: 0, width: 402, height: 874 },
      hittable: false,
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeTabBar',
      rect: { x: 0, y: 791, width: 402, height: 83 },
      hittable: true,
    },
    {
      index: 2,
      depth: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeButton',
      label: 'Home',
      rect: { x: 30, y: 800, width: 91, height: 44 },
      hittable: false,
    },
    {
      index: 3,
      depth: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeButton',
      label: 'Library',
      rect: { x: 120, y: 800, width: 92, height: 44 },
      hittable: false,
    },
    {
      index: 4,
      depth: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeButton',
      label: 'Settings',
      rect: { x: 211, y: 800, width: 91, height: 44 },
      hittable: false,
    },
    {
      index: 5,
      depth: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeButton',
      label: 'Search',
      rect: { x: 304, y: 800, width: 92, height: 44 },
      hittable: false,
    },
  ]);
}

export function coveredByTabBarSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      label: 'Example',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save draft',
      rect: { x: 16, y: 790, width: 140, height: 44 },
      hittable: false,
      interactionBlocked: 'covered',
      presentationHints: ['covered'],
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'TabBar',
      rect: { x: 0, y: 760, width: 390, height: 84 },
      hittable: true,
    },
  ]);
}

/**
 * The same tab-bar-over-button shape run through the real annotation pass, so the covered node
 * carries the scan's `coveredBy` description exactly as a capture publishes it.
 */
export function coveredByScanSnapshot(coverType = 'TabBar'): SnapshotState {
  return makeSnapshotState(
    annotateCoveredSnapshotNodes(
      [
        {
          index: 0,
          depth: 0,
          type: 'Application',
          label: 'Example',
          rect: { x: 0, y: 0, width: 390, height: 844 },
        },
        {
          index: 1,
          depth: 1,
          parentIndex: 0,
          type: 'Button',
          label: 'Save draft',
          rect: { x: 16, y: 790, width: 140, height: 44 },
          hittable: true,
        },
        {
          index: 2,
          depth: 1,
          parentIndex: 0,
          type: coverType,
          label: 'Media',
          rect: { x: 0, y: 760, width: 390, height: 84 },
          hittable: true,
        },
      ],
      { producer: 'apple-runner' },
    ),
  );
}

/**
 * An unnamed bar published as type `Other` with its UIKit class in `role`, run through the real
 * annotation pass: the scan reads the bar identity from the role, not the generic type. The Save draft
 * button is fixed beside the bar by default; `scrollable` puts it inside a scroll view instead;
 * `horizontal` puts it inside a horizontal scroller whose viewport the bar contains entirely, so no
 * scroll can reveal it.
 */
export function coveredByAnonymousTabBarScanSnapshot(
  options: { scrollable?: boolean; horizontal?: boolean } = {},
): SnapshotState {
  const scroller: RawSnapshotNode[] =
    options.scrollable || options.horizontal
      ? [
          {
            index: 1,
            depth: 1,
            parentIndex: 0,
            type: options.horizontal ? 'android.widget.HorizontalScrollView' : 'ScrollView',
            hiddenContentBelow: options.scrollable ? true : undefined,
            rect: options.horizontal
              ? { x: 0, y: 800, width: 402, height: 65 }
              : { x: 0, y: 0, width: 402, height: 874 },
          },
        ]
      : [];
  const buttonIndex = scroller.length + 1;
  return makeSnapshotState(
    annotateCoveredSnapshotNodes(
      [
        {
          index: 0,
          depth: 0,
          type: 'Application',
          label: 'Example',
          rect: { x: 0, y: 0, width: 402, height: 874 },
        },
        ...scroller,
        {
          index: buttonIndex,
          depth: scroller.length + 1,
          parentIndex: scroller.length > 0 ? 1 : 0,
          type: 'Button',
          label: 'Save draft',
          rect: options.horizontal
            ? { x: 16, y: 810, width: 140, height: 44 }
            : { x: 16, y: 800, width: 140, height: 44 },
          hittable: true,
        },
        {
          index: buttonIndex + 1,
          depth: 1,
          parentIndex: 0,
          type: 'Other',
          role: 'UITabBar',
          rect: { x: 0, y: 791, width: 402, height: 83 },
          hittable: true,
        },
      ],
      { producer: 'apple-runner' },
    ),
  );
}

export function duplicateCoveredLabelSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      label: 'Example',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save draft',
      rect: { x: 16, y: 120, width: 140, height: 44 },
      hittable: true,
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save draft',
      rect: { x: 16, y: 790, width: 140, height: 44 },
      hittable: false,
      interactionBlocked: 'covered',
      presentationHints: ['covered'],
    },
    {
      index: 3,
      depth: 1,
      parentIndex: 0,
      type: 'TabBar',
      rect: { x: 0, y: 760, width: 390, height: 84 },
      hittable: true,
    },
  ]);
}

export function nonHittableCellSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'XCUIElementTypeOther',
      label: 'Settings list',
      rect: { x: 10, y: 20, width: 300, height: 80 },
      hittable: true,
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeCell',
      label: 'Account',
      rect: { x: 20, y: 10, width: 100, height: 40 },
      hittable: false,
    },
  ]);
}

// Mirrors the #1037 Maps repro: a non-hittable map-pin annotation exact-matches
// `text="Anthropic - Headquarters"` while the real, longer-labeled row is a
// separate node. Fill/press must still proceed against the unique match (no
// stricter resolution) but should flag it as likely non-actionable.
export function mapPinAnnotationSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Other',
      label: 'Anthropic - Headquarters',
      rect: { x: 177, y: 446, width: 30, height: 30 },
      hittable: false,
    },
    {
      index: 1,
      depth: 1,
      type: 'Button',
      label: 'Anthropic - Headquarters, 548 Market St',
      rect: { x: 0, y: 786, width: 390, height: 60 },
      hittable: false,
    },
  ]);
}

export function nonTouchableGroupSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 1,
      parentIndex: 2,
      type: 'XCUIElementTypeOther',
      label: 'Clickable group',
      rect: { x: 10, y: 20, width: 300, height: 80 },
      hittable: true,
    },
    {
      index: 1,
      depth: 2,
      parentIndex: 0,
      type: 'XCUIElementTypeOther',
      label: 'Decorative group',
      rect: { x: 30, y: 40, width: 60, height: 20 },
      hittable: false,
    },
    {
      index: 2,
      depth: 0,
      type: 'XCUIElementTypeApplication',
      rect: { x: 0, y: 0, width: 390, height: 844 },
      hittable: true,
    },
  ]);
}

export function createInteractionDevice(
  snapshot: SnapshotState,
  overrides: Partial<
    Pick<
      AgentDeviceBackend,
      | 'captureSnapshot'
      | 'resolveGestureViewport'
      | 'tap'
      | 'tapTarget'
      | 'fill'
      | 'fillTarget'
      | 'focus'
      | 'longPress'
      | 'scroll'
      | 'performGesture'
      | 'confirmOffscreenTargetVisible'
      | 'probeTouchReceiver'
    >
  > & {
    platform?: AgentDeviceBackend['platform'];
    sessionMetadata?: Record<string, unknown>;
    /** An advancing clock for wait, post-action observation, and moving-target recheck loops. */
    clock?: { now: () => number; sleep: (ms: number) => Promise<void> };
  } = {},
) {
  return createAgentDevice({
    backend: {
      platform: overrides.platform ?? 'ios',
      captureSnapshot: async (...args) =>
        overrides.captureSnapshot ? await overrides.captureSnapshot(...args) : { snapshot },
      resolveGestureViewport: overrides.resolveGestureViewport
        ? async (...args) => await overrides.resolveGestureViewport?.(...args)
        : undefined,
      tap: async (...args) => await overrides.tap?.(...args),
      tapTarget: overrides.tapTarget
        ? async (...args) => await overrides.tapTarget?.(...args)
        : undefined,
      fill: async (...args) => await overrides.fill?.(...args),
      fillTarget: overrides.fillTarget
        ? async (...args) => await overrides.fillTarget?.(...args)
        : undefined,
      focus: overrides.focus ? async (...args) => await overrides.focus?.(...args) : undefined,
      longPress: overrides.longPress
        ? async (...args) => await overrides.longPress?.(...args)
        : undefined,
      scroll: overrides.scroll ? async (...args) => await overrides.scroll?.(...args) : undefined,
      performGesture: overrides.performGesture,
      probeTouchReceiver: overrides.probeTouchReceiver,
      // #1542: undefined by default, so every existing test keeps proving the
      // fail-closed refusal unchanged; only tests that opt in exercise the
      // rescue/agreement paths.
      confirmOffscreenTargetVisible: overrides.confirmOffscreenTargetVisible
        ? async (...args) => (await overrides.confirmOffscreenTargetVisible?.(...args)) ?? null
        : undefined,
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([
      { name: 'default', snapshot, metadata: overrides.sessionMetadata },
    ]),
    policy: localCommandPolicy(),
    ...(overrides.clock ? { clock: overrides.clock } : {}),
  });
}

export async function clickRefE2(device: ReturnType<typeof createInteractionDevice>) {
  return await device.interactions.click(ref('@e2'), {
    session: 'default',
  });
}

export function createFakeClock(stepMs = 300): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
} {
  let elapsed = 0;
  return {
    now: () => elapsed,
    sleep: async (ms: number) => {
      elapsed += ms > 0 ? ms : stepMs;
    },
  };
}

export function selectorReadSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      value: 'Continue',
      rect: { x: 10, y: 20, width: 100, height: 40 },
    },
  ]);
}

/**
 * Two nodes share the label `Save` but differ in depth and area, so the
 * engine's visible→deepest→smallest-area tiebreak CAN pick a winner. That is
 * exactly the tree on which the read rows disagree (#1630): `get text`
 * disambiguates to the inner node, `is` and `get attrs` fail closed on the
 * same screen, and `find exists` takes the first match.
 */
export function ambiguousSelectorReadSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save',
      rect: { x: 0, y: 0, width: 300, height: 200 },
      hittable: true,
    },
    {
      index: 2,
      depth: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Save',
      rect: { x: 10, y: 10, width: 80, height: 24 },
      hittable: true,
    },
  ]);
}

/**
 * One control reported twice by a live iOS snapshot (`interaction-targeting.fixtures`):
 * the uniqueness reads answer about the control instead of refusing.
 */
export function unverifiedWrapperChainReadSnapshot(): SnapshotState {
  return makeSnapshotState(UNVERIFIED_HITTABILITY_WRAPPER_CHAIN_NODES);
}

/**
 * React Native text reported twice by a live regular iOS snapshot
 * (`interaction-targeting.fixtures`): the uniqueness reads answer about the text
 * reporter instead of refusing a line that is on screen (#2870).
 */
export function rnTextEchoReadSnapshot(): SnapshotState {
  return makeSnapshotState(RN_TEXT_ECHO_NODES);
}

/** The same label twice in distinct subtrees: nothing collapses here (#2870). */
export function rnTextEchoDistinctSubtreeReadSnapshot(): SnapshotState {
  return makeSnapshotState(RN_TEXT_ECHO_DISTINCT_SUBTREE_NODES);
}

/** The same label mirrored at a rect beyond wrapper slack: a second run of text, not a mirror. */
export function rnTextEchoOffsetRectReadSnapshot(): SnapshotState {
  return makeSnapshotState(RN_TEXT_ECHO_OFFSET_RECT_NODES);
}

/**
 * The tree the OBSERVATION rows' structural stages are visible on (#1656). One
 * screen, three shapes a read must answer about rather than refuse or retarget:
 *
 * - `Covered action` is annotated covered, so a row whose occlusion stage
 *   refused would fail instead of reporting it.
 * - `Scrolled away` sits below the viewport, so a row whose off-screen stage
 *   refused would fail instead of reporting it.
 * - `Account` is static text inside a hittable cell, so a row that promoted
 *   would answer about the CELL instead of the text.
 *
 * Every label is unique, so the ambiguity contract is silent here and only the
 * structural stages can move an answer.
 */
export function observationStagesSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Covered action',
      rect: { x: 20, y: 700, width: 200, height: 40 },
      hittable: false,
      interactionBlocked: 'covered',
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Scrolled away',
      rect: { x: 20, y: 2000, width: 200, height: 40 },
      hittable: true,
    },
    {
      index: 3,
      depth: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeCell',
      label: 'Account row',
      rect: { x: 20, y: 100, width: 300, height: 60 },
      hittable: true,
    },
    {
      index: 4,
      depth: 2,
      parentIndex: 3,
      type: 'XCUIElementTypeStaticText',
      label: 'Account',
      rect: { x: 30, y: 110, width: 80, height: 20 },
      hittable: false,
    },
  ]);
}

/**
 * The tree that separates first-match from uniqueness rows (#1715 review).
 * Alternative one (`label="Save"`) matches two nodes that are genuinely
 * indistinguishable — same depth, same area, both on screen — so the engine's
 * tiebreak DECLINES. Alternative two (`id="save-unique"`) matches exactly one.
 *
 * `first-match` therefore answers from alternative one (2 matches), while every
 * uniqueness row skips the undecidable alternative and answers from alternative
 * two (1 match). A fixture whose first alternative is merely *tiebreakable*
 * cannot tell those apart: disambiguation succeeds there and reports the same
 * count first-match would.
 */
export function skippedAlternativeSelectorSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save',
      rect: { x: 0, y: 40, width: 100, height: 30 },
      hittable: true,
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save',
      rect: { x: 0, y: 120, width: 100, height: 30 },
      hittable: true,
    },
    {
      index: 3,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      identifier: 'save-unique',
      label: 'Confirm',
      rect: { x: 0, y: 200, width: 100, height: 30 },
      hittable: true,
    },
  ]);
}

export function createSelectorDevice(
  snapshot: SnapshotState,
  options: {
    readText?: string;
    now?: number;
    captureSnapshot?: () => BackendSnapshotResult | Promise<BackendSnapshotResult>;
    /**
     * An advancing clock, for routes that poll: with the default frozen clock a
     * wait that is never satisfied spins instead of reaching its deadline, so a
     * test asserting what `wait` RESOLVES would hang rather than fail if the
     * answer ever changed.
     */
    clock?: { now: () => number; sleep: (ms: number) => Promise<void> };
  } = {},
) {
  const session = { name: 'default', snapshot };
  const sessions = {
    get: () => session,
    set: (record) => {
      session.snapshot = record.snapshot ?? session.snapshot;
    },
  } satisfies CommandSessionStore;
  return createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async () =>
        options.captureSnapshot ? await options.captureSnapshot() : { snapshot },
      readText: async () => ({ text: options.readText ?? '' }),
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
    clock: options.clock ?? {
      now: () => options.now ?? 0,
      sleep: async () => {},
    },
  });
}
