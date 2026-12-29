import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { RawSnapshotNode, SnapshotNode } from '@agent-device/kernel/snapshot';
import type { TargetAnnotationV1 } from '@agent-device/contracts/replay';
import { computeTargetEvidence } from '@agent-device/selectors/target-evidence';
import { buildSelectorChainForNode, resolveRecordedTarget } from '@agent-device/selectors';
import { resolvePressRecordingTarget } from '@agent-device/selectors/press-retarget';
import { readNodeLocalIdentity } from '@agent-device/ad-script';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { classifyReplayTarget } from '../target-classification.ts';
import { resolveSuggestionMatchingConfig } from '../session-replay-divergence.ts';
import { resolveElementReportedTwice } from '@agent-device/selectors/interaction-targeting';
import {
  bottomTabsRealCaptureFixture,
  buildNodes,
  ELEMENT14_DISTINCT_SUBTREE_NODES,
  recordArticleEvidence,
  UNVERIFIED_HITTABILITY_WRAPPER_CHAIN_NODES,
} from '@agent-device/test-kit';

/** Verified outcomes carry the verified member + matchCount (for the post-resolution guard). */
function assertVerified(
  result: ReturnType<typeof classifyReplayTarget>,
  expected: { winnerRef: string; matchCount: number },
): void {
  assert.equal(result.verified, true);
  if (!result.verified) throw new Error('unreachable');
  assert.equal(result.winnerNode.ref, expected.winnerRef);
  assert.equal(result.matchCount, expected.matchCount);
}

const PLATFORM = 'ios' as const;

test('classifyReplayTarget: real-capture fixture verifies by @ref when the tree is unchanged', async () => {
  const recorded = recordArticleEvidence(computeTargetEvidence);
  const replayNodes = bottomTabsRealCaptureFixture();
  const winner = replayNodes.find((node) => node.label === 'Article, unselected');
  assert.ok(winner);
  const result = classifyReplayTarget({
    recorded,
    token: `@${winner.ref}`,
    nodes: replayNodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: winner.ref!, matchCount: 1 });
});

test('classifyReplayTarget: real-capture fixture — a relabeled node is identity-mismatch (path 3)', async () => {
  const recorded = recordArticleEvidence(computeTargetEvidence);
  const replayNodes = bottomTabsRealCaptureFixture();
  const winner = replayNodes.find((node) => node.label === 'Article, unselected');
  assert.ok(winner);
  // The id/label both changed (a real rename) but the selector (id="article")
  // still resolves — the recorded id no longer matches anything.
  winner.identifier = 'articles-tab';
  winner.label = 'Articles, unselected';
  const result = classifyReplayTarget({
    recorded,
    token: 'id="article"',
    nodes: replayNodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'selector-miss');
  assert.equal(result.matchCount, 0);
});

// ---------------------------------------------------------------------------
// Path 1 is caller-side (session-replay-target-verification.ts checks
// `recorded.verification === 'unverifiable'` before ever calling
// classifyReplayTarget) — covered by the wire-level test file instead.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Minimal synthetic fixture for the remaining paths: a toolbar with a save
// button, isolated from the real-capture tree's own structure so each path's
// setup stays legible.
// ---------------------------------------------------------------------------

function saveButtonRecorded(overrides: Partial<TargetAnnotationV1> = {}): TargetAnnotationV1 {
  return {
    id: 'save',
    role: 'button',
    label: 'Save',
    ancestry: [{ role: 'toolbar', label: 'Editor' }],
    sibling: 0,
    viewportOrder: 0,
    verification: 'verified',
    ...overrides,
  };
}

function saveButtonTree(): SnapshotNode[] {
  return buildNodes([
    { index: 0, type: 'Window', depth: 0 },
    { index: 1, type: 'Toolbar', label: 'Editor', depth: 1, parentIndex: 0 },
    {
      index: 2,
      type: 'Button',
      identifier: 'save',
      label: 'Save',
      rect: { x: 10, y: 10, width: 40, height: 20 },
      depth: 2,
      parentIndex: 1,
    },
  ]);
}

test('classifyReplayTarget path 2: selector-miss when the recorded target is gone', () => {
  const recorded = saveButtonRecorded();
  const nodes = buildNodes([
    { index: 0, type: 'Window', depth: 0 },
    { index: 1, type: 'Toolbar', label: 'Editor', depth: 1, parentIndex: 0 },
  ]);
  const result = classifyReplayTarget({
    recorded,
    token: 'id="save"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'selector-miss');
  assert.equal(result.matchCount, 0);
  assert.deepEqual(result.candidateNodes, []);
});

test('classifyReplayTarget path 4: verified via @ref on an unchanged tree', () => {
  const recorded = saveButtonRecorded();
  const nodes = saveButtonTree();
  const result = classifyReplayTarget({
    recorded,
    token: '@e3',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: 'e3', matchCount: 1 });
});

test('classifyReplayTarget uses the later chain alternative that resolution selected after an earlier tie', () => {
  const nodes = buildNodes([
    {
      index: 0,
      type: 'Button',
      label: 'Ambiguous',
      rect: { x: 0, y: 0, width: 40, height: 20 },
      depth: 1,
    },
    {
      index: 1,
      type: 'Button',
      label: 'Ambiguous',
      rect: { x: 60, y: 0, width: 40, height: 20 },
      depth: 1,
    },
    {
      index: 2,
      type: 'Button',
      identifier: 'save',
      label: 'Save',
      rect: { x: 0, y: 40, width: 40, height: 20 },
      depth: 1,
    },
  ]);

  const result = classifyReplayTarget({
    recorded: saveButtonRecorded({ ancestry: [], sibling: 2 }),
    token: 'label="Ambiguous" || id="save"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });

  // The first alternative ties, so `resolveSelectorChain` skips it and
  // selects `id="save"`. Deriving the domain from the first matching
  // alternative would report two ambiguous buttons instead of this one winner.
  assertVerified(result, { winnerRef: 'e3', matchCount: 1 });
});

test('classifyReplayTarget path 4: verified by ref-label fallback when the ref itself is stale', () => {
  const recorded = saveButtonRecorded();
  const nodes = saveButtonTree();
  const result = classifyReplayTarget({
    recorded,
    // A ref from a different session/generation never present in this tree.
    token: '@e999',
    nodes,
    platform: PLATFORM,
    refLabel: 'Save',
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: 'e3', matchCount: 1 });
});

test('classifyReplayTarget: an unparseable-but-@-ref token with no fallback label is a selector-miss', () => {
  const recorded = saveButtonRecorded();
  const nodes = saveButtonTree();
  const result = classifyReplayTarget({
    recorded,
    token: '@e999',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'selector-miss');
});

test('classifyReplayTarget path 5: a unique-but-wrong rebind is caught even when resolution is unique', () => {
  const recorded = saveButtonRecorded({ ancestry: [] });
  // Two "Go back" buttons at different depths: the label-only selector
  // matches both, but only one carries the recorded id. The disambiguation
  // heuristic (deepest-then-smallest-area) prefers the decoy.
  const nodes = buildNodes([
    { index: 0, type: 'Window', rect: { x: 0, y: 0, width: 400, height: 800 }, depth: 0 },
    {
      index: 1,
      type: 'Button',
      identifier: 'go-back-real',
      label: 'Go back',
      rect: { x: 0, y: 0, width: 40, height: 20 },
      depth: 2,
      parentIndex: 0,
    },
    {
      index: 2,
      type: 'Button',
      identifier: 'go-back-decoy',
      label: 'Go back',
      rect: { x: 100, y: 100, width: 40, height: 20 },
      depth: 5,
      parentIndex: 0,
    },
  ]);
  const goBackRecorded: TargetAnnotationV1 = {
    ...recorded,
    id: 'go-back-real',
    label: 'Go back',
  };
  const result = classifyReplayTarget({
    recorded: goBackRecorded,
    token: 'label="Go back"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'identity-mismatch');
  assert.equal(result.matchCount, 2);
  assert.equal(result.observedNode?.ref, 'e3'); // the decoy (index 2 -> e3), not the recorded winner
});

// ---------------------------------------------------------------------------
// Path 6: same local identity recurring under different (anonymous) parents,
// disambiguated by sibling ordinal, then by region-scoped viewportOrder.
// ---------------------------------------------------------------------------

function duplicateRowTree(): SnapshotNode[] {
  return buildNodes([
    { index: 0, type: 'Window', depth: 0 },
    { index: 1, type: 'ScrollView', identifier: 'list', depth: 1, parentIndex: 0 },
    // Two anonymous section wrappers (role only, no label) — a real
    // SectionList/FlatList shape.
    { index: 2, type: 'Other', depth: 2, parentIndex: 1 },
    { index: 3, type: 'Other', depth: 2, parentIndex: 1 },
    // Section A's rows (sibling 0, 1 within their own parent). Row 0 is
    // uniquely deepest so the disambiguation heuristic (deepest-then-
    // smallest-area) always picks it deterministically when ambiguous — used
    // to exercise a genuine path-6-verified winner below.
    {
      index: 4,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 100, width: 100, height: 20 },
      depth: 4,
      parentIndex: 2,
    },
    {
      index: 5,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 150, width: 100, height: 20 },
      depth: 3,
      parentIndex: 2,
    },
    // Section B's rows — SAME sibling ordinals (0, 1) recurring under a
    // DIFFERENT parent.
    {
      index: 6,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 200, width: 100, height: 20 },
      depth: 3,
      parentIndex: 3,
    },
    {
      index: 7,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 250, width: 100, height: 20 },
      depth: 3,
      parentIndex: 3,
    },
  ]);
}

function duplicateRowRecorded(overrides: Partial<TargetAnnotationV1> = {}): TargetAnnotationV1 {
  return {
    role: 'button',
    label: 'Row',
    ancestry: [{ role: 'other' }],
    sibling: 0,
    viewportOrder: 0,
    scrollRegion: { role: 'scrollview', id: 'list' },
    verification: 'verified',
    ...overrides,
  };
}

test('classifyReplayTarget path 6: same sibling ordinal recurring under a different parent falls through to region-scoped viewportOrder', () => {
  const nodes = duplicateRowTree();
  const recorded = duplicateRowRecorded(); // recorded winner: index 4 (e5), sibling 0, viewportOrder 0
  const result = classifyReplayTarget({
    recorded,
    token: 'role=button label="Row"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    // e5 is the uniquely-deepest match, so the real resolution has a
    // genuine (non-tied) winner here — exercising path 6's compare-with-W
    // step, not just the identity-set/region math in isolation.
    ambiguity: 'disambiguate',
  });
  // Sibling ordinal 0 recurs under both anonymous sections (e5 and e7): the
  // sibling signal alone cannot isolate. Region-scoped viewportOrder (all
  // four rows share ONE scroll region, ordered by rect center) resolves it
  // to the topmost row, e5 — which is also the real resolution winner.
  assertVerified(result, { winnerRef: 'e5', matchCount: 4 });
});

test('classifyReplayTarget path 6: viewport order resolves a lower row via document order within its region', () => {
  const nodes = duplicateRowTree();
  const recorded = duplicateRowRecorded({ viewportOrder: 2 }); // third row top-to-bottom: e7 (Section B, sibling 0)
  const result = classifyReplayTarget({
    recorded,
    token: 'role=button label="Row"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'fail-closed',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  // e7 was recorded but the CURRENT resolution winner is whatever the
  // (disabled) disambiguation left as matchList's first match — a mismatch,
  // not a verify, proving viewportOrder actually selected e7 as the
  // evidence-denoted member rather than silently accepting matchList's
  // first hit.
  assert.equal(result.kind, 'identity-mismatch');
});

test('classifyReplayTarget path 6: a recorded scroll region that no longer exists is unavailable, never compared cross-region', () => {
  const nodes = duplicateRowTree();
  // The recorded scroll region ("list") no longer exists in the replay tree.
  for (const node of nodes) {
    if (node.identifier === 'list') node.identifier = 'list-renamed';
  }
  const recorded = duplicateRowRecorded();
  const result = classifyReplayTarget({
    recorded,
    token: 'role=button label="Row"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'fail-closed',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'identity-unverifiable');
  assert.equal(result.matchCount, 4);
  assert.equal(result.candidateNodes.length, 4);
  // Document order: the candidates list is exactly the identity set in tree order.
  assert.deepEqual(
    result.candidateNodes.map((node) => node.ref),
    ['e5', 'e6', 'e7', 'e8'],
  );
});

test('classifyReplayTarget path 6: an out-of-range recorded viewportOrder falls through to identity-unverifiable', () => {
  const nodes = duplicateRowTree();
  const recorded = duplicateRowRecorded({ viewportOrder: 99 });
  const result = classifyReplayTarget({
    recorded,
    token: 'role=button label="Row"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'fail-closed',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'identity-unverifiable');
  assert.equal(result.matchCount, 4);
});

test('classifyReplayTarget: document-order determinism for equal rect centers', () => {
  // Two candidates under different anonymous sections (sibling 0 recurs, so
  // that signal never isolates), with IDENTICAL rect centers — the ONLY way
  // `orderByViewportPosition` can order them is its document-order
  // tie-break. The first one (index 2, uniquely deepest so its OWN
  // resolution winner is unambiguous) is recorded at viewportOrder 0; if the
  // tie-break were nondeterministic or reversed, the winner (e3) would not
  // match `orderedRegion[0]` and this would report a mismatch instead of
  // verified.
  const nodes = buildNodes([
    { index: 0, type: 'ScrollView', identifier: 'list', depth: 0 },
    { index: 1, type: 'Other', depth: 1, parentIndex: 0 },
    { index: 2, type: 'Other', depth: 1, parentIndex: 0 },
    {
      index: 3,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 100, width: 100, height: 20 },
      depth: 3, // uniquely deepest -> unambiguous real resolution winner
      parentIndex: 1,
    },
    {
      index: 4,
      type: 'Button',
      label: 'Row',
      rect: { x: 0, y: 100, width: 100, height: 20 }, // identical center to index 3
      depth: 2,
      parentIndex: 2,
    },
  ]);
  const recorded = duplicateRowRecorded({ sibling: 0, viewportOrder: 0 });
  const result = classifyReplayTarget({
    recorded,
    token: 'role=button label="Row"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: 'e4', matchCount: 2 });
});

// ---------------------------------------------------------------------------
// #1269 end-to-end mechanism (Ask 2): the load-bearing proof that id-demotion
// makes replay clean — not just that the id is dropped at record time. Record
// against a tree whose rows share `android:id/title`, then replay against a
// DIFFERENT tree where those shared-id rows REORDER (positions drift). The
// demoted role+label identity binds the correct row; the id path would not.
// ---------------------------------------------------------------------------

function androidSharedIdListFixture(
  rows: { id: string; label: string; y: number }[],
): SnapshotNode[] {
  const raw: RawSnapshotNode[] = [
    { index: 0, type: 'FrameLayout', depth: 0 },
    { index: 1, type: 'RecyclerView', depth: 1, parentIndex: 0 },
  ];
  rows.forEach((row, position) => {
    const wrapperIndex = 2 + position * 2;
    const titleIndex = wrapperIndex + 1;
    raw.push({
      index: wrapperIndex,
      type: 'LinearLayout',
      rect: { x: 0, y: row.y, width: 300, height: 48 },
      depth: 2,
      parentIndex: 1,
    });
    raw.push({
      index: titleIndex,
      type: 'TextView',
      identifier: row.id,
      label: row.label,
      rect: { x: 0, y: row.y, width: 300, height: 48 },
      depth: 3,
      parentIndex: wrapperIndex,
    });
  });
  return buildNodes(raw);
}

test('#1269 e2e: a demoted shared-id row rebinds by role+label after the shared-id rows reorder on replay', () => {
  const ANDROID = 'android' as const;
  // Record-time Settings root: three rows all carrying the framework id.
  const recordNodes = androidSharedIdListFixture([
    { id: 'android:id/title', label: 'Network & internet', y: 100 },
    { id: 'android:id/title', label: 'Connected devices', y: 148 },
    { id: 'android:id/title', label: 'Apps', y: 196 },
  ]);
  const target = recordNodes.find((node) => node.label === 'Connected devices')!;

  // The writer demotes the non-unique id in BOTH the tuple and the chain.
  const recorded = computeTargetEvidence({ node: target, preActionNodes: recordNodes })!;
  assert.equal(recorded.id, undefined);
  assert.equal(recorded.verification, 'verified');
  const chain = buildSelectorChainForNode(target, ANDROID, { action: 'get', nodes: recordNodes });
  assert.ok(!chain.some((entry) => entry.startsWith('id=')));
  const token = chain.join(' || '); // the recorded selector positional the replay loop re-resolves

  // Replay-time tree: a new conditional row appears at the top and the
  // shared-id rows are in a DIFFERENT document/viewport order. The recorded
  // row is now third, at a drifted position.
  const replayNodes = androidSharedIdListFixture([
    { id: 'android:id/title', label: 'Wi-Fi', y: 100 },
    { id: 'android:id/title', label: 'Apps', y: 148 },
    { id: 'android:id/title', label: 'Connected devices', y: 196 },
    { id: 'android:id/title', label: 'Network & internet', y: 244 },
  ]);
  const expected = replayNodes.find((node) => node.label === 'Connected devices')!;

  const result = classifyReplayTarget({
    recorded,
    token,
    nodes: replayNodes,
    platform: ANDROID,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: expected.ref!, matchCount: 1 });

  // Contrast — the reorder is genuinely hostile to the id path: the shared id
  // matches all four rows (no unique bind → resolution refuses), while the
  // demoted role+label resolves the correct row uniquely. This is the
  // FDR 1.0 → 0 difference the demotion buys.
  const idResolved = resolveRecordedTarget('id="android:id/title"', replayNodes, {
    platform: ANDROID,
    requireRect: true,
    ambiguity: 'fail-closed',
  });
  // Non-unique, not absent: the reason is what distinguishes "matched four
  // rows and refused" from "matched nothing".
  assert.equal(idResolved.kind === 'unresolved' ? idResolved.reason : null, 'ambiguous');
  const labelResolved = resolveRecordedTarget(
    'role="textview" label="Connected devices"',
    replayNodes,
    { platform: ANDROID, requireRect: true, ambiguity: 'fail-closed' },
  );
  assert.equal(labelResolved.kind === 'resolved' ? labelResolved.winner.ref : null, expected.ref);
});

// ---------------------------------------------------------------------------
// #1280 e2e: a PRESS on a row's clickable CONTAINER (the LinearLayout
// wrapper, not its title TextView) is identity-empty — no id, no label — so
// record-time retarget (`resolvePressRecordingTarget`) substitutes the
// labeled title descendant before either writer runs. Reorder the shared-id
// rows and insert a new one on replay: the retargeted recording rebinds the
// descendant by its (#1272-demoted) role+label. Contrast: recording the
// container itself — today's behavior, no retarget — produces a role-only
// selector shared by every row's wrapper, which refuses to bind uniquely
// under the very same reorder.
// ---------------------------------------------------------------------------

test('#1280 e2e: a retargeted press on a row container rebinds its labeled descendant after reorder + insert; the un-retargeted container recording refuses', () => {
  const ANDROID = 'android' as const;
  const recordNodes = androidSharedIdListFixture([
    { id: 'android:id/title', label: 'Network & internet', y: 100 },
    { id: 'android:id/title', label: 'Connected devices', y: 148 },
    { id: 'android:id/title', label: 'Apps', y: 196 },
  ]);
  const recordedTitle = recordNodes.find((node) => node.label === 'Connected devices')!;
  const container = recordNodes.find((node) => node.index === recordedTitle.parentIndex)!;
  assert.equal(container.type, 'LinearLayout');
  assert.equal(container.identifier, undefined);
  assert.equal(container.label, undefined);

  // What #1280 changes: the recorded step is written against the
  // retargeted descendant, not the label-less container the press hit.
  const recordedNode = resolvePressRecordingTarget(container, recordNodes);
  assert.equal(recordedNode.ref, recordedTitle.ref);
  const recorded = computeTargetEvidence({ node: recordedNode, preActionNodes: recordNodes })!;
  assert.equal(recorded.id, undefined, 'the shared android:id/title stays demoted per #1272');
  assert.equal(recorded.role, 'textview');
  assert.equal(recorded.label, 'Connected devices');
  const chain = buildSelectorChainForNode(recordedNode, ANDROID, {
    action: 'click',
    nodes: recordNodes,
  });
  const token = chain.join(' || '); // the recorded selector positional the replay loop re-resolves

  // Replay-time tree: a new conditional row appears at the top and the
  // shared-id rows are in a DIFFERENT document/viewport order.
  const replayNodes = androidSharedIdListFixture([
    { id: 'android:id/title', label: 'Wi-Fi', y: 100 },
    { id: 'android:id/title', label: 'Apps', y: 148 },
    { id: 'android:id/title', label: 'Connected devices', y: 196 },
    { id: 'android:id/title', label: 'Network & internet', y: 244 },
  ]);
  const expected = replayNodes.find((node) => node.label === 'Connected devices')!;

  const result = classifyReplayTarget({
    recorded,
    token,
    nodes: replayNodes,
    platform: ANDROID,
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
  assertVerified(result, { winnerRef: expected.ref!, matchCount: 1 });

  // Contrast: recording the CONTAINER itself (no retarget) leaves a
  // role-only identity — every row's wrapper shares it — that a fail-closed
  // replay resolve refuses to bind under the same reorder. This is the FDR
  // the retarget removes.
  const containerChain = buildSelectorChainForNode(container, ANDROID, {
    action: 'click',
    nodes: recordNodes,
  });
  assert.deepEqual(containerChain, ['role="linearlayout"']);
  const containerResolved = resolveRecordedTarget(containerChain.join(' || '), replayNodes, {
    platform: ANDROID,
    requireRect: true,
    ambiguity: 'fail-closed',
  });
  assert.equal(
    containerResolved.kind === 'unresolved' ? containerResolved.reason : null,
    'ambiguous',
    'the un-retargeted container selector refuses to bind uniquely',
  );
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// #2498 end-to-end mechanism: a read that resolved through the wrapper-chain
// collapse must verify against the SAME tree it was recorded on. Dispatch
// resolves one control reported by its own accessibility wrapper to the control;
// verification that named no winner for that pair reported IDENTITY_MISMATCH for
// a screen that had not changed, on the step's very first replay.
// ---------------------------------------------------------------------------

test('#2498 e2e: a read recorded on a collapsed wrapper chain verifies on the same tree', () => {
  const nodes = buildNodes(UNVERIFIED_HITTABILITY_WRAPPER_CHAIN_NODES);
  const reports = nodes.filter((node) => node.identifier === 'scoring_home_button');
  const control = resolveElementReportedTwice(nodes, reports);
  assert.ok(control, 'dispatch resolves the toolbar button, not the item host that reports it');
  const recorded = computeTargetEvidence({ node: control, preActionNodes: nodes });
  assert.ok(recorded);

  // `is <predicate>` and `get attrs` verify without disambiguation.
  const result = classifyReplayTarget({
    recorded,
    token: 'id="scoring_home_button"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: false,
    ambiguity: 'fail-closed',
  });
  assertVerified(result, { winnerRef: 'e2', matchCount: 2 });
});

test('#2498 e2e: matches in distinct subtrees stay a refusal, not a collapse to one of them', () => {
  const nodes = buildNodes(ELEMENT14_DISTINCT_SUBTREE_NODES);
  const recordedWinner = nodes.find((node) => node.type === 'XCUIElementTypeButton');
  assert.ok(recordedWinner);
  const recorded = computeTargetEvidence({ node: recordedWinner, preActionNodes: nodes });
  assert.ok(recorded);

  const result = classifyReplayTarget({
    recorded,
    token: 'label="Team Standup"',
    nodes,
    platform: PLATFORM,
    refLabel: undefined,
    requireRect: false,
    ambiguity: 'fail-closed',
  });
  assert.equal(result.verified, false);
  if (result.verified) throw new Error('unreachable');
  assert.equal(result.kind, 'identity-mismatch');
  assert.equal(result.matchCount, 4);
});

// `get text` and `is text` ask for the text, so the recorded step holds while every match shows it.
test.each([
  { step: 'get', positionals: ['text', 'label="About"'] },
  { step: 'is', positionals: ['text', 'label="About"', 'About'] },
  { step: 'is', positionals: ['label="About"', 'text', 'About'] },
  { step: 'is', positionals: ['TEXT', 'label="About"', 'About'] },
])(
  'a recorded $step text step verifies while its matches show one text',
  ({ step, positionals }) => {
    const about = (index: number, type: string, label = 'About') => ({
      index,
      type,
      label,
      depth: 1,
      parentIndex: 0,
      rect: { x: 0, y: index * 50, width: 200, height: 40 },
    });
    const window = { index: 0, type: 'Window', depth: 0 };
    const recordNodes = buildNodes([window, about(1, 'Button'), about(2, 'StaticText')]);
    const recorded = computeTargetEvidence({ node: recordNodes[1]!, preActionNodes: recordNodes });
    assert.ok(recorded);
    const replay = (nodes: SnapshotNode[], token = 'label="About"') =>
      classifyReplayTarget({
        recorded,
        token,
        nodes,
        platform: PLATFORM,
        refLabel: undefined,
        ...resolveSuggestionMatchingConfig({ command: step, positionals, flags: {} }),
      });

    assertVerified(replay(recordNodes), { winnerRef: 'e2', matchCount: 2 });
    // Another element with the same text now comes first: the answer did not change.
    const reordered = buildNodes([window, about(1, 'StaticText'), about(2, 'Button')]);
    assertVerified(replay(reordered), { winnerRef: 'e2', matchCount: 2 });
    // The recorded element is present, but the selector now also matches another text.
    const different = buildNodes([window, about(1, 'Button'), about(2, 'Button', 'Version')]);
    assert.equal(replay(different, 'role=button').verified, false);
  },
);

// Split resolver: dispatch resolution runs occlusion/visibility filters verification does not
// replicate, so dispatch can resolve a different member than the one verified. These fixtures pin
// the verification side; the post-resolution guard that refuses the split pre-action is pinned
// beside `packages/command-runtime/src/commands/interaction/runtime/replay-target-guard.ts`.

/** Two "Save" buttons; A (deeper) is covered, B is the visible sibling. */
function coveredDeeperSaveButtons(identifiers: { a: string; b: string }): SnapshotNode[] {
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
      depth: 3,
      parentIndex: 0,
      type: 'Button',
      identifier: identifiers.a,
      label: 'Save',
      rect: { x: 16, y: 120, width: 140, height: 44 },
      interactionBlocked: 'covered',
    },
    {
      index: 2,
      depth: 1,
      parentIndex: 0,
      type: 'Button',
      identifier: identifiers.b,
      label: 'Save',
      rect: { x: 16, y: 790, width: 140, height: 44 },
      hittable: true,
    },
  ]).nodes;
}

function classifySaveButton(nodes: SnapshotNode[], recorded: TargetAnnotationV1) {
  return classifyReplayTarget({
    recorded,
    token: 'label="Save"',
    nodes,
    platform: 'ios',
    refLabel: undefined,
    requireRect: true,
    ambiguity: 'disambiguate',
  });
}

test('split resolver: verification verifies the covered deeper node while dispatch would resolve its visible sibling', () => {
  const nodes = coveredDeeperSaveButtons({ a: 'save-a', b: 'save-b' });
  const nodeA = nodes.find((node) => node.identifier === 'save-a');
  assert.ok(nodeA);
  const result = classifySaveButton(nodes, {
    id: 'save-a',
    role: 'button',
    label: 'Save',
    ancestry: [{ role: 'application', label: 'Example' }],
    sibling: 0,
    viewportOrder: 0,
    verification: 'verified',
  });
  // Verification's unfiltered domain: both buttons match; the identity set isolates A; the
  // unfiltered disambiguation winner is also A (deepest) — path 4 verified.
  assertVerified(result, { winnerRef: nodeA.ref!, matchCount: 2 });
});

test('same-identity duplicates: verification denotes the covered member A among two identical id/role/label buttons', () => {
  const nodes = coveredDeeperSaveButtons({ a: 'save', b: 'save' });
  const nodeA = nodes[1]!;
  const nodeB = nodes[2]!;
  assert.deepEqual(readNodeLocalIdentity(nodeA), readNodeLocalIdentity(nodeB));
  const result = classifySaveButton(nodes, {
    id: 'save',
    role: 'button',
    label: 'Save',
    ancestry: [{ role: 'application', label: 'Example' }],
    sibling: 0,
    viewportOrder: 0,
    verification: 'verified',
  });
  // matchCount 2 (both match); path 6 sibling ordinal isolates A, which is also the unfiltered
  // disambiguation winner → verified on A.
  assertVerified(result, { winnerRef: nodeA.ref!, matchCount: 2 });
});
