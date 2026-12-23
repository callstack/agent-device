import { IOS_SIMULATOR, MACOS_DEVICE, TVOS_SIMULATOR } from './__tests__/device-fixtures.ts';
import { AppError } from '@agent-device/kernel/errors';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { attachRefs, type RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { IosSystemSurfaceProvenance } from '@agent-device/contracts/ios-system-surface';
import type { AppleRunnerSnapshotResult } from './snapshot-presentation.ts';
import { presentAppleRunnerSnapshot, readAppleSnapshotResult } from './snapshot-presentation.ts';
import {
  assertSnapshotScreenOrigin,
  attachSnapshotViewportEvidence,
  copySnapshotViewportEvidence,
} from '@agent-device/contracts/capture';

const NO_VIEWPORT_ROOT = { index: 0, type: 'Application', label: 'App' };

test.each([
  {
    snapshotViewport: { kind: 'derived', rect: { x: 0, y: 0, width: 551, height: 813 } },
    expected: { kind: 'derived', rect: { x: 0, y: 0, width: 551, height: 813 } },
  },
  {
    snapshotViewport: { kind: 'missing', reason: 'not-provided' },
    expected: { kind: 'missing', reason: 'not-provided' },
  },
  {
    snapshotViewport: { kind: 'missing', reason: 'invalid' },
    expected: { kind: 'missing', reason: 'invalid' },
  },
  {
    snapshotViewport: { kind: 'reported', rect: { x: 0, y: 0, width: 0, height: 813 } },
    expected: { kind: 'missing', reason: 'invalid' },
  },
  { snapshotViewport: null, expected: { kind: 'missing', reason: 'invalid' } },
])(
  'explicit unknown viewport stays observable without gaining screen authority: %j',
  async ({ snapshotViewport, expected }) => {
    const read = readAppleSnapshotResult(
      {
        snapshotViewport,
        nodes: [
          { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 551, height: 813 } },
          {
            index: 1,
            parentIndex: 0,
            type: 'Button',
            identifier: 'action',
            rect: { x: 240, y: 90, width: 220, height: 42 },
            hittable: true,
          },
        ],
      },
      IOS_SIMULATOR,
    );
    assert.deepEqual(read.viewportEvidence, expected);
    const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, read);
    assert.equal(
      presented.nodes.some((node) => node.identifier === 'action'),
      true,
    );
    assert.equal(presented.viewport, undefined);
    await assert.rejects(
      assertSnapshotScreenOrigin(presented.nodes, 'Captured action'),
      (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'COMMAND_FAILED');
        assert.equal(error.details?.reason, 'window-origin-unknown');
        assert.equal(error.details?.dispatched, 'no');
        return true;
      },
    );
  },
);

test('a scoped runner payload keeps the tab ownership the runner proved before scoping', () => {
  // #3531: `snapshot -s Home` leaves only the item; the runner carries the TabBar it removed.
  const rect = { x: 0, y: 0, width: 390, height: 844 };
  const read = readAppleSnapshotResult(
    {
      snapshotViewport: { kind: 'reported', rect },
      nodes: [
        {
          index: 0,
          type: 'Button',
          label: 'Home',
          rect: { x: 0, y: 780, width: 97, height: 49 },
          hittable: true,
          roleContext: { tabOwner: 'tab-bar' },
        },
      ],
    },
    IOS_SIMULATOR,
  );
  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, { scope: 'Home' }, read);
  assert.deepEqual(
    attachRefs(presented.nodes, 'dense', 'apple').map((node) => [node.kind, node.roleContext]),
    [['tab', { tabOwner: 'tab-bar' }]],
  );
});

test('reported runner viewport retains screen authority through the wire reader and presenter', async () => {
  const rect = { x: 241, y: 224, width: 551, height: 813 };
  const read = readAppleSnapshotResult(
    {
      snapshotViewport: { kind: 'reported', rect },
      nodes: [
        { index: 0, type: 'Application', rect },
        {
          index: 1,
          parentIndex: 0,
          type: 'Button',
          identifier: 'action',
          rect: { x: 481, y: 314, width: 220, height: 42 },
          hittable: true,
        },
      ],
    },
    IOS_SIMULATOR,
  );
  assert.deepEqual(read.viewportEvidence, { kind: 'reported', rect });
  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, read);
  assert.deepEqual(presented.viewport, { width: 551, height: 813 });
  assert.deepEqual(presented.nodes.find((node) => node.identifier === 'action')?.rect, {
    x: 481,
    y: 314,
    width: 220,
    height: 42,
  });
  const priorUnknown = attachSnapshotViewportEvidence([], {
    kind: 'missing',
    reason: 'not-provided',
  });
  copySnapshotViewportEvidence(presented.nodes, priorUnknown);
  await assert.doesNotReject(assertSnapshotScreenOrigin(priorUnknown, 'Captured action'));
});

function presentSparse(overrides: Partial<AppleRunnerSnapshotResult> = {}) {
  return () =>
    presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
      nodes: [NO_VIEWPORT_ROOT],
      truncated: true,
      quality: {
        state: 'sparse',
        backend: 'private-ax',
        reason: 'no usable snapshot backend',
        reasonCode: 'sparse-tree',
      },
      ...overrides,
    });
}

function catchPresent(overrides: Partial<AppleRunnerSnapshotResult> = {}): AppError {
  try {
    presentSparse(overrides)();
  } catch (error) {
    assert.ok(error instanceof AppError);
    return error;
  }
  assert.fail('expected the presentation to refuse the payload');
}

test('a sparse-declared payload keeps the engine reason and adds the runner verdict', () => {
  const error = catchPresent();

  assert.equal(error.code, 'COMMAND_FAILED');
  assert.equal(error.message, 'regular iOS snapshot presentation requires a valid viewport');
  assert.deepEqual(error.details?.snapshotQuality, {
    state: 'sparse',
    backend: 'private-ax',
    reason: 'no usable snapshot backend',
    reasonCode: 'sparse-tree',
  });
  assert.match(String(error.details?.hint), /No snapshot backend could read this screen/);
  assert.match(String(error.details?.hint), /screenshot as visual truth and coordinate taps/);
});

test('the refusal carries the viewport reason the payload actually produced', () => {
  assert.equal(catchPresent().details?.reason, 'missing-viewport');
  assert.equal(
    catchPresent({ nodes: [{ ...NO_VIEWPORT_ROOT, rect: { x: 0, y: 0, width: 0, height: 0 } }] })
      .details?.reason,
    'invalid-viewport',
  );
});

test('a backend the runner deferred to stays a refusal rather than becoming a retry', () => {
  const deferred = catchPresent({
    quality: { state: 'sparse', backend: 'private-ax', reasonCode: 'deferred' },
  });

  assert.equal(deferred.details?.retriable, undefined);
  assert.equal(deferred.details?.reason, 'missing-viewport');
});

test('a sparse capture of a presented system surface names the surface host', () => {
  const error = catchPresent({
    systemSurface: { bundleId: 'com.apple.SafariViewService', kind: 'web-auth' },
  });

  assert.match(
    String(error.details?.hint),
    /com\.apple\.SafariViewService hosts the surface presented over the app/,
  );
  assert.deepEqual(error.details?.systemSurface, {
    bundleId: 'com.apple.SafariViewService',
    kind: 'web-auth',
  });
});

// The registry, not the wire, decides the kind: a payment host stamped with the wrong kind reads
// back as `payment`, and a bundle id the registry does not know is dropped rather than surfaced.
test('the wire reader takes surface kind from the registry and drops unregistered hosts', () => {
  const mismatched = readAppleSnapshotResult(
    {
      systemSurface: { bundleId: 'com.apple.PassbookUIService', kind: 'web-auth' },
    },
    IOS_SIMULATOR,
  );
  assert.deepEqual(mismatched.systemSurface, {
    bundleId: 'com.apple.PassbookUIService',
    kind: 'payment',
  });

  const unregistered = readAppleSnapshotResult(
    {
      systemSurface: { bundleId: 'com.example.notahost', kind: 'payment' },
    },
    IOS_SIMULATOR,
  );
  assert.equal(unregistered.systemSurface, undefined);
});

test('a sparse payload failing another invariant still carries the verdict', () => {
  const error = catchPresent({
    nodes: [
      { ...NO_VIEWPORT_ROOT, rect: { x: 0, y: 0, width: 390, height: 844 } },
      { index: 1, parentIndex: 9, type: 'Button', label: 'Orphan' },
    ],
  });

  assert.equal(error.details?.reason, 'invalid-presented-payload');
  assert.deepEqual(error.details?.snapshotQuality, {
    state: 'sparse',
    backend: 'private-ax',
    reason: 'no usable snapshot backend',
    reasonCode: 'sparse-tree',
  });
});

test('an undeclared rootless payload keeps the plain engine invariant', () => {
  const error = catchPresent({ quality: { state: 'healthy', backend: 'tree' } });

  assert.deepEqual(error.details, { reason: 'missing-viewport', field: 'viewport' });
});

test('a sparse verdict still presents the nodes it did read', () => {
  const nodes = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [
      {
        index: 0,
        type: 'Application',
        label: 'App',
        rect: { x: 0, y: 0, width: 390, height: 844 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'Button',
        label: 'Not Now',
        rect: { x: 40, y: 400, width: 80, height: 40 },
        hittable: true,
      },
    ],
    truncated: true,
    quality: { state: 'sparse', backend: 'private-ax', reasonCode: 'sparse-tree' },
  }).nodes;

  assert.deepEqual(
    nodes.map((node) => node.label),
    ['App', 'Not Now'],
  );
});

const SYSTEM_SHEET: IosSystemSurfaceProvenance = {
  bundleId: 'com.apple.SafariViewService',
  kind: 'web-auth',
};

test('a presented system surface travels with an undeclared-payload refusal as typed provenance', () => {
  try {
    presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
      nodes: [NO_VIEWPORT_ROOT],
      quality: { state: 'healthy', backend: 'tree' },
      systemSurface: SYSTEM_SHEET,
    });
  } catch (error) {
    assert.ok(error instanceof AppError);
    assert.deepEqual((error.details as Record<string, unknown>).systemSurface, SYSTEM_SHEET);
    assert.equal((error.details as Record<string, unknown>).snapshotQuality, undefined);
    return;
  }
  assert.fail('expected the presentation to refuse the payload');
});

test('readAppleSnapshotResult keeps registry-known system surface provenance only', () => {
  const known = readAppleSnapshotResult(
    {
      nodes: [],
      systemSurface: { bundleId: 'com.apple.SafariViewService', kind: 'web-auth' },
    },
    IOS_SIMULATOR,
  );
  assert.deepEqual(known.systemSurface, SYSTEM_SHEET);

  const unknown = readAppleSnapshotResult(
    {
      nodes: [],
      systemSurface: { bundleId: 'com.example.PhishingService', kind: 'web-auth' },
    },
    IOS_SIMULATOR,
  );
  assert.equal(unknown.systemSurface, undefined);

  const springboardDropped = readAppleSnapshotResult(
    {
      nodes: [],
      systemSurface: { bundleId: 'com.apple.springboard', kind: 'system-overlay' },
    },
    IOS_SIMULATOR,
  );
  assert.equal(springboardDropped.systemSurface, undefined);

  const springboardOverlayFlag = readAppleSnapshotResult(
    {
      nodes: [],
      springboardOverlay: true,
    },
    IOS_SIMULATOR,
  );
  assert.equal(springboardOverlayFlag.springboardOverlay, true);
  assert.equal(springboardOverlayFlag.systemSurface, undefined);

  const springboardOverlayNonBool = readAppleSnapshotResult(
    {
      nodes: [],
      springboardOverlay: 'yes',
    },
    IOS_SIMULATOR,
  );
  assert.equal(springboardOverlayNonBool.springboardOverlay, undefined);
});

test('a healthy payload with valid viewport roots still presents', () => {
  const screen: RawSnapshotNode = {
    index: 0,
    type: 'Application',
    rect: { x: 0, y: 0, width: 390, height: 844 },
  };
  const button: RawSnapshotNode = {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Not Now',
    rect: { x: 16, y: 400, width: 80, height: 32 },
    hittable: true,
  };
  const nodes = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [screen, button],
  }).nodes;
  assert.deepEqual(
    nodes.map((node) => node.index),
    [0, 1],
  );
});

// A runner capture with no viewport box omits `hittable` on the nodes it could not decide (#2891);
// the host presents them undecided rather than minting a value.
test('a runner payload with the hittable bit absent presents without declaring it', () => {
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 390, height: 844 },
      hittable: false,
    },
    { index: 1, parentIndex: 0, type: 'Other', rect: { x: 0, y: 0, width: 390, height: 844 } },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Not Now',
      rect: { x: 16, y: 400, width: 80, height: 32 },
    },
  ];
  for (const interactiveOnly of [false, true]) {
    const presented = presentAppleRunnerSnapshot(
      IOS_SIMULATOR,
      { interactiveOnly },
      { nodes },
    ).nodes;
    const button = presented.find((node) => node.label === 'Not Now');
    assert.ok(button, `interactiveOnly=${interactiveOnly}: the undecided button is presented`);
    assert.equal('hittable' in button, false);
  }
});

// The keyboard band the runner measured for a capture (#2660). The strictness budget that decides
// what cannot be placed belongs to `readSnapshotKeyboardBandFact` in @agent-device/kernel, which owns
// that table; this seam owns forwarding AND the proof that it forwards through that reader. The
// same-process capture path feeds `result.keyboard` straight into the tap/click occlusion guard in
// packages/selectors/src/keyboard-occlusion.ts before any serialization, so a seam that
// passed the raw wire value through would hand the guard an unvalidated shape with nothing red.
// The malformed cases below are what prove the routing; kernel/src/record.test.ts owns the table.

test('the reader forwards each published keyboard band shape unchanged', () => {
  // The landscape band #2653 confirmed on iPhone 17 Pro: the runner answers `app.keyboards` in the
  // app's own orientation space, so the daemon reads these numbers beside node rects unchanged.
  assert.deepEqual(
    readAppleSnapshotResult(
      {
        keyboard: { kind: 'visible', frame: { x: 0, y: 198, width: 874, height: 204 } },
      },
      IOS_SIMULATOR,
    ).keyboard,
    { kind: 'visible', frame: { x: 0, y: 198, width: 874, height: 204 } },
  );
  assert.deepEqual(
    readAppleSnapshotResult({ keyboard: { kind: 'absent' } }, IOS_SIMULATOR).keyboard,
    {
      kind: 'absent',
    },
  );
  assert.deepEqual(
    readAppleSnapshotResult(
      {
        keyboard: { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' },
      },
      IOS_SIMULATOR,
    ).keyboard,
    { kind: 'unmeasurable', reason: 'keyboard-frame-query-timeout' },
  );
});

test('the reader keeps the runner tree binding on its keyboard band', () => {
  assert.deepEqual(
    readAppleSnapshotResult({ keyboard: { kind: 'absent', treeBound: true } }, IOS_SIMULATOR)
      .keyboard,
    { kind: 'absent', treeBound: true },
  );
});

// #3565: the runner classifies the presentation on the acquisition it is about to present, and this
// seam is the only place that fact becomes a TS value. Forwarding the raw wire string would let a
// payload spelling a state this vocabulary never declared reach settle as if a producer had read it.
test('the reader forwards the presented-surface fact through the kernel reader (#3565)', () => {
  assert.equal(
    readAppleSnapshotResult({ presentedSurface: 'presented' }, IOS_SIMULATOR).presentedSurface,
    'presented',
  );
  assert.equal(
    readAppleSnapshotResult({ presentedSurface: 'absent' }, IOS_SIMULATOR).presentedSurface,
    'absent',
  );
  assert.equal(
    readAppleSnapshotResult({ presentedSurface: 'unknown' }, IOS_SIMULATOR).presentedSurface,
    'unknown',
  );
  assert.equal(
    readAppleSnapshotResult({ presentedSurface: 'no-sheet' }, IOS_SIMULATOR).presentedSurface,
    'unknown',
  );
});

test('a capture the runner classified nothing publishes no presented-surface fact', () => {
  // The terminals (a sparse payload, an AX-unavailable failure) and any older runner answer with no
  // key. The daemon must read that as no evidence, not as a screen the producer proved clear.
  assert.equal(readAppleSnapshotResult({ nodes: [] }, IOS_SIMULATOR).presentedSurface, undefined);
});

test('a capture from a tier that never reads the keyboard publishes no fact at all', () => {
  // The query sweep and private-AX tiers answer with no `keyboard` key, which is how the daemon
  // learns to keep deriving the band from that tree instead of being told the screen is clear.
  assert.equal(readAppleSnapshotResult({ nodes: [] }, IOS_SIMULATOR).keyboard, undefined);
});

// Routing proof: every reason below is emitted only by the kernel reader, never by a wire producer.
// One case per reason code — enough that a seam forwarding the raw payload fails on each branch,
// without re-owning the shape table kernel/src/record.test.ts already pins exhaustively.
test('a malformed keyboard payload is restated by the kernel reader, never forwarded raw', () => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    ['visible', 'malformed-fact'],
    [{ kind: 'measured' }, 'unrecognized-kind'],
    [{ kind: 'unmeasurable' }, 'unreported-reason'],
    [{ kind: 'visible', frame: { x: 0, y: 198, width: 0, height: 204 } }, 'invalid-visible-frame'],
  ];

  for (const [payload, reason] of cases) {
    const read = readAppleSnapshotResult({ keyboard: payload }, IOS_SIMULATOR).keyboard;
    assert.deepEqual(read, { kind: 'unmeasurable', reason }, `payload ${JSON.stringify(payload)}`);
  }
});

// #3182: the response publishes the box the fold already resolved for the presentation, never a
// second box and never a zero. The viewport the validator receives and the viewport the capture
// publishes must be the same evidence — if the fold validated against one box and the response
// published another, a consumer scaling rects against `viewport` would scale against a screen the
// numbers were never checked against.
test('the published viewport is the root box the presentation validated against (#3182)', () => {
  const screen: RawSnapshotNode = {
    index: 0,
    type: 'Application',
    rect: { x: 0, y: 0, width: 390, height: 844 },
  };
  const button: RawSnapshotNode = {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Open',
    rect: { x: 16, y: 400, width: 80, height: 32 },
    hittable: true,
  };

  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [screen, button],
  });

  assert.deepEqual(presented.viewport, { width: 390, height: 844 });
});

test('the published viewport follows the quality payload the fold prefers (#3182)', () => {
  // A scoped capture can carry an unscoped quality payload whose Application root is the screen;
  // the fold resolves the viewport from those roots, and the response must publish that same box.
  const scopedRoot: RawSnapshotNode = {
    index: 0,
    type: 'Application',
    rect: { x: 0, y: 100, width: 390, height: 400 },
  };
  const qualityRoot: RawSnapshotNode = {
    index: 0,
    type: 'Application',
    rect: { x: 0, y: 0, width: 390, height: 844 },
  };

  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [scopedRoot],
    qualityPayload: { nodes: [qualityRoot], truncated: false, scope: null },
  });

  assert.deepEqual(presented.viewport, { width: 390, height: 844 });
});

test('a capture with no usable viewport box publishes no viewport, never a zero (#3182)', () => {
  // `runnerFatal` skips presentation, so this exercises the publication seam alone: a zero-extent
  // root is the failed Apple read, and the guard must answer with absence.
  const fatalZero = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [{ index: 0, type: 'Application', rect: { x: 0, y: 0, width: 0, height: 0 } }],
    runnerFatal: true,
  });
  assert.equal('viewport' in fatalZero, false);

  const rootless = presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
    nodes: [{ index: 0, type: 'Other' }],
    runnerFatal: true,
  });
  assert.equal('viewport' in rootless, false);

  // The guard itself, off the early return: raw is the projection that validates no box, so it is the
  // one that reaches publication still holding an unchecked root. A zero-extent Application there
  // must answer with absence rather than the failed read's dimensions.
  const rawZero = presentAppleRunnerSnapshot(
    IOS_SIMULATOR,
    { raw: true },
    {
      nodes: [{ index: 0, type: 'Application', rect: { x: 0, y: 0, width: 0, height: 0 } }],
    },
  );
  assert.equal('viewport' in rawZero, false);
});

test('a raw projection publishes no viewport, because nothing validated its box (#3182)', () => {
  // The engine validates the viewport only for the regular projection. Publishing the largest root
  // under `raw` would hand the caller the same largest-rect guess #3182 exists to retire, labelled
  // as a measured fact — and the regular path would refuse this very payload.
  const presented = presentAppleRunnerSnapshot(
    IOS_SIMULATOR,
    { raw: true },
    {
      nodes: [
        { index: 0, type: 'Other', rect: { x: 0, y: 0, width: 120, height: 44 } },
        {
          index: 1,
          parentIndex: 0,
          type: 'Button',
          label: 'Open',
          rect: { x: 16, y: 900, width: 80, height: 32 },
          hittable: true,
        },
      ],
    },
  );

  assert.equal('viewport' in presented, false);
});

test('runner presented and quality nodes share RN interpretation without replacing raw evidence', () => {
  const node = { index: 0, type: 'Other', value: 'checkbox, unchecked' };
  const result = readAppleSnapshotResult(
    {
      nodes: [node],
      qualityPayload: { nodes: [node], truncated: false },
    },
    IOS_SIMULATOR,
  );
  for (const interpreted of [result.nodes?.[0], result.qualityPayload?.nodes[0]]) {
    assert.equal(interpreted?.checked, false);
    assert.equal(interpreted?.value, node.value);
    assert.equal(interpreted?.type, node.type);
    assert.equal(interpreted?.iosValueSemantics?.role, 'checkbox');
  }
  assert.equal('checked' in node, false);
});

for (const device of [IOS_SIMULATOR, MACOS_DEVICE]) {
  test(`runner ${device.appleOs} reads native states on presented and quality payloads`, () => {
    const nodes = [
      { index: 0, type: 'Switch', value: '0' },
      { index: 1, type: 'SecureTextField' },
      { index: 2, type: 'TextField', enabled: false },
      { index: 3, type: 'Switch', value: '1', checked: false },
      { index: 4, type: 'Other', value: 'checkbox, unchecked' },
    ];
    const result = readAppleSnapshotResult(
      { nodes, qualityPayload: { nodes, truncated: false } },
      device,
    );
    for (const interpreted of [result.nodes!, result.qualityPayload!.nodes]) {
      assert.equal(interpreted[0]!.checked, false);
      assert.deepEqual([interpreted[1]!.editable, interpreted[1]!.password], [true, true]);
      assert.deepEqual(
        [interpreted[2]!.enabled, interpreted[2]!.editable, interpreted[2]!.password],
        [false, true, false],
      );
      assert.equal(interpreted[3]!.checked, false);
      assert.equal(
        interpreted[4]!.iosValueSemantics?.role,
        device.appleOs === 'ios' ? 'checkbox' : undefined,
      );
    }
    assert.equal('checked' in nodes[0]!, false);
  });
}

test('a clipped system alert passes host validation and retains its typed quality note', () => {
  const note = { code: 'regular-geometry-clipped', clippedNodeCount: 1, droppedNodeCount: 1 };
  const read = readAppleSnapshotResult(
    {
      nodes: [
        {
          index: 0,
          type: 'Alert',
          label: 'Tracking',
          rect: { x: 18, y: 70, width: 354, height: 716 },
          depth: 0,
          hittable: false,
        },
        {
          index: 1,
          type: 'Button',
          label: 'Ask App Not to Track',
          rect: { x: 48, y: 700, width: 294, height: 86 },
          depth: 1,
          parentIndex: 0,
          hittable: true,
        },
      ],
      truncated: false,
      snapshotQualityNotes: [note],
    },
    IOS_SIMULATOR,
  );
  const presentation = presentAppleRunnerSnapshot(IOS_SIMULATOR, { interactiveOnly: true }, read);
  assert.equal(
    presentation.nodes.some((node) => node.label === 'Ask App Not to Track'),
    true,
  );
  assert.deepEqual(read.qualityNotes, [note]);
  assert.equal(read.quality, undefined);
});

// #4654: a tvOS runner folds its tree with plain viewport intersection, because the tvOS focus
// effect scales a focused cell past its row by design and the row clip would hide that content.
// The host then revalidates that already-presented payload, so it must use the fold policy the
// producer used. The frames below are the reporter's `snapshot -i --raw` capture of a focused tile
// on a tvOS home row: raw 24 is the focused cell, raw 25/26/28 are its content scaled ×1.05 around
// the cell's centre, and raw 21 is the row that the host treated as the clip.
function tvFocusScaledRowNodes(): RawSnapshotNode[] {
  return [
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 1920, height: 1080 }, depth: 0 },
    {
      index: 1,
      parentIndex: 0,
      type: 'CollectionView',
      identifier: 'home-collection',
      rect: { x: 0, y: 0, width: 1920, height: 1080 },
      depth: 1,
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Cell',
      rect: { x: 0, y: 210, width: 1920, height: 501 },
      depth: 2,
    },
    {
      index: 3,
      parentIndex: 2,
      type: 'CollectionView',
      rect: { x: 0, y: 210, width: 1920, height: 501 },
      depth: 3,
    },
    {
      index: 4,
      parentIndex: 3,
      type: 'Cell',
      identifier: 'tile-cell-1',
      rect: { x: 96, y: 210, width: 333.6, height: 501 },
      depth: 4,
      hittable: true,
    },
    {
      index: 5,
      parentIndex: 4,
      type: 'Other',
      label: 'Focused tile',
      rect: { x: 96, y: 210, width: 333.5, height: 501 },
      depth: 5,
      focused: true,
      hittable: true,
    },
    {
      index: 6,
      parentIndex: 5,
      type: 'Other',
      label: 'Focused tile',
      rect: { x: 96, y: 210, width: 333.5, height: 501 },
      depth: 6,
    },
    {
      index: 7,
      parentIndex: 6,
      type: 'Other',
      label: 'Focused tile',
      rect: { x: 87.6625, y: 197.475, width: 350.175, height: 526.05 },
      depth: 7,
    },
    {
      index: 8,
      parentIndex: 7,
      type: 'Other',
      rect: { x: 87.6625, y: 197.475, width: 350.175, height: 526.05 },
      depth: 8,
    },
  ];
}

test('a tvOS runner payload keeps its plain-viewport fold through host validation (#4654)', () => {
  const read = readAppleSnapshotResult(
    {
      nodes: tvFocusScaledRowNodes(),
      snapshotViewport: { kind: 'reported', rect: { x: 0, y: 0, width: 1920, height: 1080 } },
    },
    TVOS_SIMULATOR,
  );

  const presented = presentAppleRunnerSnapshot(TVOS_SIMULATOR, undefined, read);

  const focused = presented.nodes.find((node) => node.focused === true);
  assert.equal(focused?.label, 'Focused tile');
  assert.equal(focused?.hittable, true);
  // The tvOS fold publishes the focus-scaled frame it observed, so the capture keeps it verbatim.
  assert.deepEqual(presented.nodes.find((node) => node.index === 7)?.rect, {
    x: 87.6625,
    y: 197.475,
    width: 350.175,
    height: 526.05,
  });
});

test('an interactive tvOS snapshot lists the focused tile its row clip would hide (#4654)', () => {
  const read = readAppleSnapshotResult(
    {
      nodes: tvFocusScaledRowNodes(),
      snapshotViewport: { kind: 'reported', rect: { x: 0, y: 0, width: 1920, height: 1080 } },
    },
    TVOS_SIMULATOR,
  );

  const presented = presentAppleRunnerSnapshot(TVOS_SIMULATOR, { interactiveOnly: true }, read);

  const focused = presented.nodes.filter((node) => node.focused === true);
  assert.equal(focused.length, 1);
  assert.equal(focused[0]?.label, 'Focused tile');
  assert.equal(focused[0]?.hittable, true);
});

test('a tvOS runner payload still refuses a node outside the viewport (#4654)', () => {
  const offScreenAction: RawSnapshotNode = {
    index: 9,
    parentIndex: 3,
    type: 'Button',
    label: 'Below the screen',
    rect: { x: 0, y: 1400, width: 200, height: 80 },
    depth: 4,
    hittable: true,
  };
  const read = readAppleSnapshotResult(
    {
      nodes: [...tvFocusScaledRowNodes(), offScreenAction],
      snapshotViewport: { kind: 'reported', rect: { x: 0, y: 0, width: 1920, height: 1080 } },
    },
    TVOS_SIMULATOR,
  );

  assert.throws(
    () => presentAppleRunnerSnapshot(TVOS_SIMULATOR, undefined, read),
    (error: unknown) => {
      if (!(error instanceof AppError)) return false;
      const details = error.details as {
        reason?: string;
        index?: number;
        frame?: { y: number };
      };
      // The refusal keeps naming the node the producer published at that index.
      return (
        details.reason === 'regular-node-outside-cumulative-clip' &&
        details.index === 9 &&
        details.frame?.y === 1400
      );
    },
  );
});

test('a tvOS runner payload still refuses an actionable node with no frame (#4654)', () => {
  const framelessAction: RawSnapshotNode = {
    index: 9,
    parentIndex: 3,
    type: 'Button',
    label: 'Nowhere',
    depth: 4,
    hittable: true,
  };
  const read = readAppleSnapshotResult(
    {
      nodes: [...tvFocusScaledRowNodes(), framelessAction],
      snapshotViewport: { kind: 'reported', rect: { x: 0, y: 0, width: 1920, height: 1080 } },
    },
    TVOS_SIMULATOR,
  );

  assert.throws(
    () => presentAppleRunnerSnapshot(TVOS_SIMULATOR, undefined, read),
    (error: unknown) =>
      error instanceof AppError &&
      (error.details as { reason?: string }).reason === 'regular-degenerate-actionable-node',
  );
});

test('a handheld runner payload still refuses a node outside its cumulative clip (#4654)', () => {
  assert.throws(
    () =>
      presentAppleRunnerSnapshot(IOS_SIMULATOR, undefined, {
        nodes: tvFocusScaledRowNodes(),
        viewportEvidence: { kind: 'reported', rect: { x: 0, y: 0, width: 1920, height: 1080 } },
      }),
    (error: unknown) =>
      error instanceof AppError &&
      (error.details as { reason?: string }).reason === 'regular-node-outside-cumulative-clip',
  );
});

test('runner wire keeps real verdicts independent of clipping notes', () => {
  const quality = { state: 'recovered', backend: 'queries', reasonCode: 'ax-rejected' };
  const note = { code: 'regular-geometry-clipped', clippedNodeCount: 1, droppedNodeCount: 2 };
  const read = readAppleSnapshotResult(
    { snapshotQuality: quality, snapshotQualityNotes: [note] },
    IOS_SIMULATOR,
  );
  assert.equal(read.quality?.state, 'recovered');
  assert.equal(read.quality?.backend, 'queries');
  assert.equal(read.quality?.reasonCode, 'ax-rejected');
  assert.deepEqual(read.qualityNotes, [note]);
  assert.equal(readAppleSnapshotResult({ nodes: [] }, IOS_SIMULATOR).quality, undefined);
  assert.equal(
    readAppleSnapshotResult({ snapshotQuality: quality }, IOS_SIMULATOR).qualityNotes,
    undefined,
  );
});
