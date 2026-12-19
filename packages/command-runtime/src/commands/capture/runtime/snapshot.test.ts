import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  AgentDeviceBackend,
  BackendSnapshotOptions,
  BackendSnapshotResult,
} from '@agent-device/contracts/backend';
import type {
  IosSnapshotProducer,
  KnownIosSnapshotProducer,
} from '@agent-device/contracts/ios-snapshot';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type { CommandSessionStore } from '@agent-device/contracts/runtime-contract';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import type { PostGestureOutcome } from '@agent-device/contracts/snapshot-model';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import {
  attachSnapshotClickabilityEvidence,
  readSnapshotClickabilityEvidence,
} from '@agent-device/contracts/capture';
import { formatPostGestureOutcomeWarning } from '@agent-device/capture-kit/post-gesture-stability';

test('runtime snapshot captures nodes and updates the session baseline', async () => {
  let stored: Parameters<CommandSessionStore['set']>[0] | undefined;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
        backend: 'xctest',
      }),
      appName: 'Demo',
      appBundleId: 'com.example.demo',
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => undefined,
      set: (record) => {
        stored = record;
      },
    },
    policy: localCommandPolicy(),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal(result.nodes[0]?.label, 'Home');
  assert.equal(result.truncated, false);
  assert.equal(result.appName, 'Demo');
  assert.equal(result.appBundleId, 'com.example.demo');
  assert.equal(stored?.snapshot?.nodes[0]?.label, 'Home');
});

test('the first snapshot distinguishes an unknown foreground owner from a proven one', async () => {
  const capture = {
    snapshot: makeSnapshotState([], { backend: 'xctest' }),
    appName: 'Session app',
    appBundleId: 'com.example.session',
  };
  const unknown = createSnapshotOnlyDevice({ ...capture, foregroundOwnerApp: null });
  const result = await unknown.capture.snapshot({});
  assert.equal('appName' in result, false);
  assert.equal('appBundleId' in result, false);

  const proven = createSnapshotOnlyDevice({
    ...capture,
    foregroundOwnerApp: { bundleId: 'com.example.actual' },
  });
  const actual = await proven.capture.snapshot({});
  assert.equal(actual.appBundleId, 'com.example.actual');
  assert.equal(actual.appName, 'com.example.actual');
});

test('runtime snapshot preserves unknown hierarchy completeness for engine-owned iOS acquisition', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: {
      nodes: [],
      backend: 'xctest',
      producer: 'appium-source',
      createdAt: 1,
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal(result.truncated, undefined);
});

/**
 * An absent `truncated` is only "not truncated" when the producer would have noticed (#2188
 * invariant 5). #2199 moved that answer out of the producer capability table into a truncation
 * table of its own, so this pins the whole producer axis rather than the one Appium case above.
 */
test('runtime snapshot upgrades an absent truncation flag only for producers that observe it', async () => {
  const expected = {
    'apple-runner': false,
    'simulator-ax-bridge': false,
    'appium-source': undefined,
    'revyl-ios-tree': undefined,
  } as const satisfies Record<KnownIosSnapshotProducer, boolean | undefined>;

  for (const producer of Object.keys(expected) as KnownIosSnapshotProducer[]) {
    const device = createSnapshotOnlyDevice({
      snapshot: { nodes: [], backend: 'xctest', producer, createdAt: 1 },
    });

    const result = await device.capture.snapshot({ session: 'default' });

    assert.equal(result.truncated, expected[producer], producer);
  }
});

test('runtime snapshot leaves truncation unknown for a producer this host does not list', async () => {
  // A plugin built against another release can name a producer this host has no registry row for.
  const producer = 'future-ios-tree' as IosSnapshotProducer;
  const device = createSnapshotOnlyDevice({
    snapshot: { nodes: [], backend: 'xctest', producer, createdAt: 1 },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal(result.truncated, undefined);
});

test('runtime snapshot recognizes equivalent bounds and still updates its baseline', async () => {
  let stored: Parameters<CommandSessionStore['set']>[0] | undefined;
  let rect = { x: 10, y: 20, width: 100, height: 40 };
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Button', label: 'Save', rect }], {
        comparisonSafe: true,
      }),
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => stored,
      set: (record) => {
        stored = record;
      },
    },
    policy: localCommandPolicy(),
  });

  await device.capture.snapshot({ session: 'default' });
  rect = { height: 40, width: 100, y: 20, x: 10 };
  const repeated = await device.capture.snapshot({ session: 'default' });

  assert.equal(repeated.unchanged?.nodeCount, 1);
  assert.equal(stored?.snapshot?.nodes, repeated.nodes);

  const forced = await device.capture.snapshot({ session: 'default', forceFull: true });
  assert.equal(forced.unchanged, undefined);

  rect = { ...rect, x: 11 };
  const moved = await device.capture.snapshot({ session: 'default' });
  assert.equal(moved.unchanged, undefined);
  assert.equal(stored?.snapshot?.nodes[0]?.rect?.x, 11);
});

test('runtime snapshot uses the Appium sparse-tree disclosure for Appium acquisition', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: {
      nodes: [{ ref: 'e1', index: 0, type: 'XCUIElementTypeApplication', depth: 0 }],
      backend: 'xctest',
      producer: 'appium-source',
      createdAt: 1,
    },
  });

  const result = await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings?.[0] ?? '', /^Appium page source exposed only/);
  assert.doesNotMatch(result.warnings?.[0] ?? '', /XCTest|simulator/);
});

test('runtime snapshot forwards interactive capture options', async () => {
  let observedOptions: BackendSnapshotOptions | undefined;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async (_context, options) => {
        observedOptions = options;
        return {
          snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
            backend: 'xctest',
          }),
        };
      },
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => undefined,
      set: () => {},
    },
    policy: localCommandPolicy(),
  });

  await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assert.equal(observedOptions?.interactiveOnly, true);
  assert.deepEqual(observedOptions, {
    customActions: undefined,
    depth: undefined,
    interactiveOnly: true,
    raw: undefined,
    scope: undefined,
  });

  await device.capture.snapshot({ session: 'default', interactiveOnly: true, customActions: true });

  assert.equal(observedOptions?.customActions, true);
});

test('runtime diff snapshot initializes and then compares against session baseline', async () => {
  const session = {
    name: 'default',
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Before' }]),
  };
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'After' }]),
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => session,
      set: (record) => {
        session.snapshot = record.snapshot!;
      },
    },
    policy: localCommandPolicy(),
  });

  const result = await device.capture.diffSnapshot({ session: 'default' });

  assert.equal(result.baselineInitialized, false);
  assert.equal(result.summary.additions, 1);
  assert.equal(result.summary.removals, 1);
  assert.equal(session.snapshot.nodes[0]?.label, 'After');
});

test('runtime diff snapshot initializes baseline when no previous snapshot exists', async () => {
  let stored: Parameters<CommandSessionStore['set']>[0] | undefined;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Initial' }]),
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => undefined,
      set: (record) => {
        stored = record;
      },
    },
    policy: localCommandPolicy(),
  });

  const result = await device.capture.diffSnapshot({ session: 'default' });

  assert.equal(result.baselineInitialized, true);
  assert.deepEqual(result.summary, { additions: 0, removals: 0, unchanged: 1 });
  assert.deepEqual(result.lines, []);
  assert.equal(stored?.snapshot?.nodes[0]?.label, 'Initial');
});

test('runtime snapshot emits filtered Android guidance from backend analysis', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([], { truncated: false, backend: 'android' }),
    analysis: {
      rawNodeCount: 42,
      maxDepth: 6,
    },
  });

  const result = await device.capture.snapshot({
    session: 'default',
    interactiveOnly: true,
    depth: 3,
  });

  assert.deepEqual(result.warnings, [
    'Interactive snapshot is empty after filtering 42 raw Android nodes. Likely causes: the app content is not accessibility-visible yet, a transient route change, or depth/filter options hid the target.',
    'Interactive output is empty at depth 3; retry without -d.',
  ]);
});

test('runtime snapshot renders the system-surface disclosure from Android annotations or SnapshotState.systemSurface', async () => {
  const cases = [
    {
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'FrameLayout', label: 'Shade' }], {
        truncated: false,
        backend: 'android',
      }),
      androidSnapshot: { backend: 'android-helper' as const, systemSurfaceOnly: true },
      match: /system surface \(notification shade, quick settings[\s\S]*press back or swipe up/,
    },
    {
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'FrameLayout', label: 'Shade' }], {
        truncated: false,
        backend: 'android',
        systemSurface: { kind: 'android-system-overlay' as const },
      }),
      match: /system surface \(notification shade, quick settings/,
    },
    {
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Application', label: 'Sheet' }], {
        truncated: false,
        backend: 'xctest',
        systemSurface: { bundleId: 'com.apple.SafariViewService', kind: 'web-auth' as const },
      }),
      match: /system web sign-in sheet/,
    },
  ];
  for (const { match, ...input } of cases) {
    const result = await createSnapshotOnlyDevice(input).capture.snapshot({ session: 'default' });
    assert.equal(result.warnings?.length, 1);
    assert.match(String(result.warnings?.[0]), match);
  }
});

test('runtime snapshot warns when iOS interactive output is root-only', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Application' }], {
      truncated: false,
      backend: 'xctest',
    }),
  });

  const result = await device.capture.snapshot({
    session: 'default',
    interactiveOnly: true,
  });

  assert.deepEqual(result.warnings, [
    'iOS interactive snapshot exposed only the application root. XCTest accessibility queries can fail to enumerate some simulator UI trees even when screenshots and direct gestures still work. Use screenshot as visual truth, try a scoped/full snapshot for diagnostics, and prefer direct selectors when known.',
  ]);
});

test('runtime snapshot flags a merged accessibility leaf and surfaces backend warnings', async () => {
  const mergedLabel = Array.from({ length: 30 }, (_, i) => `Row ${i}, Tap`).join(', ');
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Application', label: 'App' },
        { index: 1, depth: 1, parentIndex: 0, type: 'Other', label: mergedLabel },
        { index: 2, depth: 1, parentIndex: 0, type: 'Button', label: 'Ok' },
      ],
      { truncated: false, backend: 'xctest' },
    ),
    warnings: [
      'Recovered this snapshot with the fallback accessibility backend after sparse tree.',
    ],
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal(result.warnings?.length, 2);
  assert.equal(
    result.warnings?.[0],
    'Recovered this snapshot with the fallback accessibility backend after sparse tree.',
  );
  assert.match(String(result.warnings?.[1]), /e2 \[Other\] merges ~60 labels/);
  assert.match(String(result.warnings?.[1]), /marks a container as accessible/);
  assert.match(String(result.warnings?.[1]), /screenshot as visual truth/);
});

test('runtime snapshot does not flag prose text or labeled containers with children', async () => {
  const prose = Array.from({ length: 30 }, (_, i) => `clause ${i}`).join(', ');
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Application', label: 'App' },
        // Long comma-joined prose on a text node: content, not a collapsed container.
        { index: 1, depth: 1, parentIndex: 0, type: 'StaticText', label: prose },
        // Same label shape on a container WITH children: not a merged leaf.
        { index: 2, depth: 1, parentIndex: 0, type: 'Other', label: prose },
        { index: 3, depth: 2, parentIndex: 2, type: 'Button', label: 'Ok' },
      ],
      { truncated: false, backend: 'xctest' },
    ),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings ?? [], []);
});

test('runtime snapshot renders the structured quality verdict and skips legacy detectors', async () => {
  const mergedLabel = Array.from({ length: 30 }, (_, i) => `Row ${i}, Tap`).join(', ');
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Application', label: 'App' },
        { index: 1, depth: 1, parentIndex: 0, type: 'Other', label: mergedLabel },
      ],
      {
        truncated: true,
        backend: 'xctest',
        snapshotQuality: {
          state: 'recovered',
          backend: 'queries',
          reason: 'snapshot returned only structural application/window nodes',
          collapsedLeafIndexes: [1],
        },
      },
    ),
    quality: {
      state: 'recovered',
      backend: 'queries',
      reason: 'snapshot returned only structural application/window nodes',
      collapsedLeafIndexes: [1],
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal(result.warnings?.length, 3);
  assert.match(
    String(result.warnings?.[0]),
    /Detected an overly complex or slow accessibility tree/,
  );
  assert.match(String(result.warnings?.[0]), /queries snapshot backend/);
  assert.match(String(result.warnings?.[0]), /It is OK to continue/);
  assert.match(String(result.warnings?.[0]), /snapshotQuality\.reason/);
  assert.match(String(result.warnings?.[1]), /@e2 \[Other\] merges many labels/);
  // The fixture is a cut capture; the shared disclosure follows the verdict's own warnings.
  assert.match(String(result.warnings?.[2]), /cut at a backend limit/);
  assert.deepEqual(result.snapshotQuality?.state, 'recovered');
});

test('runtime snapshot renders healthy-capture disclosures from the verdict alone', async () => {
  const tabBarLabel = Array.from({ length: 12 }, (_, i) => `Tab ${i}`).join(', ');
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Application', label: 'App' },
        { index: 1, depth: 1, parentIndex: 0, type: 'Other', label: tabBarLabel },
        { index: 2, depth: 1, parentIndex: 0, type: 'Button', label: 'Ok' },
      ],
      {
        truncated: false,
        backend: 'xctest',
        snapshotQuality: {
          state: 'healthy',
          backend: 'tree',
          customActions: { read: 12, candidates: 19, truncated: 0, blocked: false },
          collapsedLeafIndexes: [1],
        },
      },
    ),
    quality: {
      state: 'healthy',
      backend: 'tree',
      customActions: { read: 12, candidates: 19, truncated: 0, blocked: false },
      collapsedLeafIndexes: [1],
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [
    'Custom actions were read for 12 of 19 merged elements, on-screen ones first; the remaining 7 were not read, so an absent actions list on those is not evidence that they have none. Scroll them into view and re-run to read them.',
    "@e2 [Other] merges many labels into a single accessibility element. The app likely marks a container as accessible, which hides every descendant from assistive tech and automation — the children cannot be addressed individually. Fix the app's accessibility (mark the rows, not the container); until then use screenshot as visual truth and coordinate taps.",
  ]);
});

test('runtime snapshot does not warn for a normal iOS interactive output', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Application' },
        { index: 1, depth: 1, type: 'Button', label: 'Continue' },
      ],
      { truncated: false, backend: 'xctest' },
    ),
  });

  const result = await device.capture.snapshot({
    session: 'default',
    interactiveOnly: true,
  });

  assert.equal(result.warnings, undefined);
});

test('runtime snapshot warns when Android hierarchy looks like a React Native overlay', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Text', label: 'LogBox' },
        { index: 1, depth: 1, type: 'Text', label: 'Warnings' },
        { index: 2, depth: 1, type: 'Button', label: 'Dismiss' },
      ],
      { truncated: false, backend: 'android' },
    ),
  });

  const result = await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot warns on collapsed Android React Native warning banners', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        {
          index: 0,
          depth: 0,
          type: 'android.widget.TextView',
          label: 'Warning: Each child in a list should have a unique "key" prop.',
        },
      ],
      { truncated: false, backend: 'android' },
    ),
  });

  const result = await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot does not suggest full-screen React Native warning parents', async () => {
  const result = await createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        {
          index: 0,
          depth: 0,
          type: 'XCUIElementTypeOther',
          label: '!, Open debugger to view warnings.',
          rect: { x: 0, y: 0, width: 402, height: 874 },
        },
        {
          index: 1,
          depth: 1,
          type: 'XCUIElementTypeOther',
          label: '!, Open debugger to view warnings.',
          rect: { x: 10, y: 786, width: 382, height: 68 },
        },
      ],
      { truncated: false, backend: 'xctest' },
    ),
  }).capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
  assert.doesNotMatch(result.warnings?.[0] ?? '', /@e1/);
});

test('runtime snapshot recognizes Android React Native stack overlays with Dismiss and Minimize controls', async () => {
  const result = await createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'android.widget.TextView', label: 'useOnyx.ts:80:43' },
        { index: 1, depth: 1, type: 'android.widget.Button', label: 'Dismiss' },
        { index: 2, depth: 1, type: 'android.widget.TextView', label: 'Minimize' },
      ],
      { truncated: false, backend: 'android' },
    ),
  }).capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot recognizes Android RedBox stacks without Minimize', async () => {
  const result = await createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'android.widget.TextView', label: 'useOnyx.ts:80:43' },
        { index: 1, depth: 1, type: 'android.widget.Button', label: 'Dismiss' },
      ],
      { truncated: false, backend: 'android' },
    ),
  }).capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot warns when iOS hierarchy looks like a React Native overlay', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        {
          index: 0,
          depth: 0,
          type: 'XCUIElementTypeOther',
          label: 'React Native RedBox',
        },
        {
          index: 1,
          depth: 1,
          type: 'XCUIElementTypeStaticText',
          value: 'Runtime Error',
        },
        {
          index: 2,
          depth: 1,
          type: 'XCUIElementTypeButton',
          identifier: 'Reload JS',
        },
      ],
      { truncated: false, backend: 'xctest' },
    ),
  });

  const result = await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot targets React Native LogBox close icon instead of warning body', async () => {
  const result = await createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'XCUIElementTypeOther', label: 'LogBox' },
        {
          index: 1,
          depth: 1,
          type: 'XCUIElementTypeStaticText',
          label: 'Warning: Each child in a list should have a unique "key" prop.',
        },
        { index: 2, depth: 1, type: 'XCUIElementTypeButton', label: '×' },
      ],
      { truncated: false, backend: 'xctest' },
    ),
  }).capture.snapshot({ session: 'default', interactiveOnly: true });

  assertReactNativeOverlayWarning(result.warnings);
});

test('runtime snapshot does not warn for ordinary Android validation errors', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'Text', label: 'Validation errors' },
        { index: 1, depth: 1, type: 'Text', label: 'Required' },
        { index: 2, depth: 1, type: 'Button', label: 'Submit order' },
      ],
      { truncated: false, backend: 'android' },
    ),
  });

  const result = await device.capture.snapshot({ session: 'default', interactiveOnly: true });

  assert.equal(result.warnings, undefined);
});

test('runtime snapshot stale-drop warning uses the runtime clock', async () => {
  const session = {
    name: 'default',
    snapshot: makeSnapshotState(
      Array.from({ length: 20 }, (_, index) => ({
        index,
        depth: 0,
        type: 'Text',
        label: `Before ${index}`,
      })),
      { backend: 'android' },
    ),
  };
  session.snapshot.createdAt = 1_000;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Text', label: 'After' }], {
        truncated: false,
        backend: 'android',
        createdAt: 3_500,
      }),
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => session,
      set: (record) => {
        session.snapshot = record.snapshot!;
      },
    },
    policy: localCommandPolicy(),
    clock: {
      now: () => 1_500,
      sleep: async () => {},
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [
    'Recent snapshots dropped sharply in node count, which suggests stale or mid-transition UI. Use screenshot as visual truth, wait briefly, then re-snapshot once.',
  ]);
});

test('runtime snapshot stale-drop warning uses backend snapshot timestamps when supplied', async () => {
  const session = {
    name: 'default',
    snapshot: makeSnapshotState(
      Array.from({ length: 20 }, (_, index) => ({
        index,
        depth: 0,
        type: 'Text',
        label: `Before ${index}`,
      })),
      { backend: 'android' },
    ),
  };
  session.snapshot.createdAt = 10_000;
  const currentSnapshot = makeSnapshotState(
    [{ index: 0, depth: 0, type: 'Text', label: 'After' }],
    {
      backend: 'android',
    },
  );
  currentSnapshot.createdAt = 11_500;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: currentSnapshot,
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => session,
      set: (record) => {
        session.snapshot = record.snapshot!;
      },
    },
    policy: localCommandPolicy(),
    clock: {
      now: () => 1_000_000,
      sleep: async () => {},
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [
    'Recent snapshots dropped sharply in node count, which suggests stale or mid-transition UI. Use screenshot as visual truth, wait briefly, then re-snapshot once.',
  ]);
});

test('runtime snapshot stale-drop warning falls back to runtime clock on backend clock skew', async () => {
  const session = {
    name: 'default',
    snapshot: makeSnapshotState(
      Array.from({ length: 20 }, (_, index) => ({
        index,
        depth: 0,
        type: 'Text',
        label: `Before ${index}`,
      })),
      { backend: 'android' },
    ),
  };
  session.snapshot.createdAt = 10_000;
  const currentSnapshot = makeSnapshotState(
    [{ index: 0, depth: 0, type: 'Text', label: 'After' }],
    {
      backend: 'android',
    },
  );
  currentSnapshot.createdAt = 8_500;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({
      snapshot: currentSnapshot,
    })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => session,
      set: (record) => {
        session.snapshot = record.snapshot!;
      },
    },
    policy: localCommandPolicy(),
    clock: {
      now: () => 11_500,
      sleep: async () => {},
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [
    'Recent snapshots dropped sharply in node count, which suggests stale or mid-transition UI. Use screenshot as visual truth, wait briefly, then re-snapshot once.',
  ]);
});

function createSnapshotBackend(
  captureSnapshot: (
    options: BackendSnapshotOptions | undefined,
  ) => BackendSnapshotResult | Promise<BackendSnapshotResult>,
): AgentDeviceBackend {
  return {
    platform: 'ios',
    captureSnapshot: async (_context, options) => await captureSnapshot(options),
  };
}

function createSnapshotOnlyDevice(result: BackendSnapshotResult) {
  return createAgentDevice({
    backend: createSnapshotBackend(() => result),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => undefined,
      set: () => {},
    },
    policy: localCommandPolicy(),
  });
}

function assertReactNativeOverlayWarning(warnings: string[] | undefined) {
  assert.equal(warnings?.length, 1);
  assert.match(warnings[0] ?? '', /Hint: React Native warning\/error overlay detected/);
  assert.match(warnings[0] ?? '', /agent-device react-native dismiss-overlay/);
  assert.match(warnings[0] ?? '', /verifies the overlay is gone/);
}

test('runtime snapshot discloses a cut capture the same way on every backend', async () => {
  for (const backend of ['android', 'xctest'] as const) {
    const device = createSnapshotOnlyDevice({
      snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
        truncated: true,
        backend: backend,
      }),
    });

    const result = await device.capture.snapshot({ session: 'default' });

    assert.equal(result.truncated, true, backend);
    const cut = (result.warnings ?? []).filter((warning) => /cut at a backend limit/.test(warning));
    assert.equal(cut.length, 1, `${backend}: ${JSON.stringify(result.warnings)}`);
  }

  const complete = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      truncated: false,
      backend: 'android',
    }),
  });
  const result = await complete.capture.snapshot({ session: 'default' });
  assert.equal(
    (result.warnings ?? []).some((warning) => /cut at a backend limit/.test(warning)),
    false,
  );
});

// The measured keyboard band is public output (#2660): `snapshot --json` is how a caller learns which
// band the tap guard measured, and a backend that measured nothing has to leave the key off rather
// than answer for a keyboard it never looked at.

test('runtime snapshot publishes the keyboard band its capture measured', async () => {
  const band = { kind: 'visible', frame: { x: 0, y: 583, width: 402, height: 291 } } as const;
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      backend: 'xctest',
      keyboard: band,
    }),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.keyboard, band);
});

test('runtime snapshot leaves the keyboard band off when the backend measured none', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      backend: 'xctest',
    }),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal('keyboard' in result, false);
});

test('runtime snapshot warns when its tree was read on a surface still moving after a gesture', async () => {
  const outcome: PostGestureOutcome = {
    kind: 'unsettled',
    gesture: { action: 'scroll', positionals: ['down'] },
  };
  const device = createSnapshotOnlyDevice({
    snapshot: {
      ...makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
        backend: 'xctest',
      }),
      postGestureOutcome: outcome,
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [formatPostGestureOutcomeWarning(outcome)]);
  assert.deepEqual(result.postGestureOutcome, outcome);
});

test('runtime snapshot publishes a launched app that was still loading as its outcome', async () => {
  const outcome: PostGestureOutcome = {
    kind: 'loading',
    gesture: { action: 'open', positionals: [] },
  };
  const device = createSnapshotOnlyDevice({
    snapshot: {
      ...makeSnapshotState([{ index: 0, depth: 0, type: 'Application', label: 'Demo' }], {
        backend: 'xctest',
      }),
      postGestureOutcome: outcome,
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.postGestureOutcome, outcome);
  assert.deepEqual(result.warnings, [formatPostGestureOutcomeWarning(outcome)]);
});

test('runtime snapshot publishes no outcome for a tree read at rest', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      backend: 'xctest',
    }),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal('postGestureOutcome' in result, false);
});

test('runtime snapshot warns when a gesture produced no visible change', async () => {
  const outcome: PostGestureOutcome = {
    kind: 'no-effect',
    gesture: { action: 'scroll', positionals: ['up'] },
  };
  const device = createSnapshotOnlyDevice({
    snapshot: {
      ...makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
        backend: 'xctest',
      }),
      postGestureOutcome: outcome,
    },
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.warnings, [formatPostGestureOutcomeWarning(outcome)]);
});

// The box a capture's rects are measured in is public output (#3182) for the same reason the
// keyboard band is: `snapshot --json` is how a caller learns the surface to scale against, and a
// producer that measured no box has to leave the key off rather than claim a screen it never read.

test('runtime snapshot publishes the viewport its producer measured', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      backend: 'android',
      viewport: snapshotViewportSizeFrom({ x: 0, y: 0, width: 1080, height: 2400 }),
    }),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(result.viewport, { width: 1080, height: 2400 });
});

test('runtime snapshot leaves the viewport off when the producer measured no box', async () => {
  const device = createSnapshotOnlyDevice({
    snapshot: makeSnapshotState([{ index: 0, depth: 0, type: 'Window', label: 'Home' }], {
      backend: 'android',
    }),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.equal('viewport' in result, false);
});

// The Android helper's clickability evidence is retained by object identity. Presentation and
// public-response copies must carry it while projecting viewport from the canonical state (#3182).
// Losing it makes Maestro fall back to document order and tap an inert duplicate (Android smoke lane).
test('runtime snapshot carries backend clickability evidence through presentation and response copies', async () => {
  const clickability = {
    kind: 'exact',
    provider: 'android-helper',
    clickableByNodeIndex: new Map([
      [0, false],
      [1, true],
    ]),
    longClickableByNodeIndex: new Map([
      [0, false],
      [1, false],
    ]),
  } as const;
  const state = makeSnapshotState(
    [
      { index: 0, depth: 0, type: 'TextView', label: 'Inert duplicate target' },
      { index: 1, depth: 0, type: 'Button', label: 'Clickable duplicate target' },
    ],
    {
      backend: 'android',
      producer: 'android-uiautomator',
      viewport: snapshotViewportSizeFrom({ x: 0, y: 0, width: 1080, height: 2400 }),
    },
  );
  attachSnapshotClickabilityEvidence(state, clickability);
  let stored: Parameters<CommandSessionStore['set']>[0] | undefined;
  const device = createAgentDevice({
    backend: createSnapshotBackend(() => ({ snapshot: state })),
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: {
      get: () => undefined,
      set: (record) => {
        stored = record;
      },
    },
    policy: localCommandPolicy(),
  });

  const result = await device.capture.snapshot({ session: 'default' });

  assert.deepEqual(readSnapshotClickabilityEvidence(stored?.snapshot), clickability);
  assert.deepEqual(readSnapshotClickabilityEvidence(result), clickability);
  assert.equal(JSON.stringify(result).includes('clickability'), false);
  assert.deepEqual(result.viewport, { width: 1080, height: 2400 });
});
