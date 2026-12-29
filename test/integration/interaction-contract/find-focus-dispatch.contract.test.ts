import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { InteractionGuarantee } from '@agent-device/contracts/interaction-guarantees';
import { findNoMatchRefusal } from '@agent-device/selectors/interaction-error';
import { KEYBOARD_COVERED_BAND_RECT, keyboardCoveredTabBarSnapshot } from '@agent-device/test-kit';
import { assertRpcError, assertRpcOk } from '../provider-scenarios/assertions.ts';
import { PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS } from '../provider-scenarios/test-timeouts.ts';
import { scenarioName, scenarioNames } from './coverage-manifest.ts';
import { FIND_FOCUS_DISPATCH_COVERAGE } from './find-focus-dispatch.coverage.ts';
import {
  closedDrawerSnapshot,
  fullyTiledParentSnapshot,
  nonHittableButtonSnapshot,
} from './fixtures.ts';
import {
  runnerQuerySelectorEntry,
  runnerSnapshotEntry,
  runnerTapEntry,
  runnerTypeEntry,
  withIosContractDaemon,
} from './daemon-harness.ts';
import {
  APPLICATION_NODE,
  coveredFormTree,
  fieldFillingCellTree,
  labelBesideFieldTree,
  labelledWrapperTree,
  namedFieldBesideSiblingTree,
  nonHittableRowTree,
  partlyTiledCardTree,
  twinFormTree,
  twoFieldsTree,
} from './find-focus-dispatch.fixtures.ts';

// ADR 0011 Layer 3, find-focus-dispatch path: mutating `find <locator> focus` and the focus leg of
// `find <locator> type`. These run over the daemon harness because the seam lives in the daemon's
// find handler — it captures its own tree and dispatches the point itself, so no in-process device
// harness can reach it. The transcript is the proof: a refusal that dispatched anyway would either
// consume an unscripted tap entry or leave a scripted one behind.

const scenario = (guarantee: InteractionGuarantee): string =>
  scenarioName(FIND_FOCUS_DISPATCH_COVERAGE, guarantee);

const KEYBOARD_TREE = keyboardCoveredTabBarSnapshot().nodes;

test(
  scenario('keyboardOcclusion'),
  async () => {
    // One scripted capture and no tap entry: `assertComplete` is what proves the refusal stopped the
    // dispatch, which is #2622's whole point.
    await withIosContractDaemon([runnerSnapshotEntry(KEYBOARD_TREE)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Form', 'focus']),
        500,
        'COMMAND_FAILED',
        /Ref @e2 is behind the visible keyboard and cannot be focused safely/,
      );
      const details = readErrorDetails(error);
      assert.equal(details.reason, 'tap_keyboard_occludes_target');
      assert.equal(details.ref, '@e2');
      assert.deepEqual(details.rect, { x: 148, y: 791, width: 104, height: 83 });
      assert.deepEqual(details.keyboardFrame, { x: 0, y: 583, width: 402, height: 291 });
      assert.equal(details.dispatched, 'no');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'keyboardOcclusion')[1]!,
  async () => {
    // The closest negative: the same tree with the app's button lifted above the band.
    const aboveBand = KEYBOARD_TREE.map((node) =>
      node.index === 1 ? { ...node, rect: { x: 148, y: 470, width: 104, height: 110 } } : node,
    );

    await withIosContractDaemon(
      [runnerSnapshotEntry(aboveBand), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Form', 'focus']));
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 525 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'keyboardOcclusion')[2]!,
  async () => {
    // The producer's band, scripted onto the capture, over a tree the tree-derived rule refuses to
    // measure (the keys are hoisted off the docking edge, which is what the iOS runner's projected
    // tree reports when the band comes from the runner's own keyboard probe). So the only source of
    // the refusal below is `match.keyboard` reaching the guard — delete the seam's forwarding and
    // this scenario dispatches into a transcript with no tap entry, which `assertComplete` fails.
    const liftedTree = keyboardCoveredTabBarSnapshot({ keyboardLifted: true }).nodes;

    await withIosContractDaemon(
      [
        runnerSnapshotEntry(liftedTree, {
          keyboard: { kind: 'visible', frame: KEYBOARD_COVERED_BAND_RECT },
        }),
      ],
      async (daemon) => {
        const error = assertRpcError(
          await daemon.callCommand('find', ['label', 'Form', 'focus']),
          500,
          'COMMAND_FAILED',
          /Ref @e2 is behind the visible keyboard and cannot be focused safely/,
        );
        const details = readErrorDetails(error);
        assert.equal(details.reason, 'tap_keyboard_occludes_target');
        assert.deepEqual(details.keyboardFrame, KEYBOARD_COVERED_BAND_RECT);
        assert.equal(details.dispatched, 'no');
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenario('occlusion'),
  async () => {
    await withIosContractDaemon([runnerSnapshotEntry(coveredFormTree())], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Form', 'focus']),
        500,
        'COMMAND_FAILED',
        /Matched element @e2 is covered by another visible element and cannot be focused safely/,
      );
      assert.equal(readErrorDetails(error).reason, 'target_covered');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenario('disambiguation'),
  async () => {
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(twinFormTree()),
        runnerSnapshotEntry(twinFormTree()),
        runnerTapEntry({}),
      ],
      async (daemon) => {
        const ambiguous = assertRpcError(
          await daemon.callCommand('find', ['label', 'Form', 'focus']),
          500,
          'AMBIGUOUS_MATCH',
          /find matched 2 elements for label "Form"/,
        );
        assert.deepEqual(readErrorDetails(ambiguous).candidates, [
          '@e2 [button] "Form"',
          '@e3 [button] "Form"',
        ]);

        // --first is the only narrowing find offers, and the narrowed match goes through this seam.
        assertRpcOk(
          await daemon.callCommand('find', ['label', 'Form', 'focus'], { findFirst: true }),
        );
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenario('nonHittable'),
  async () => {
    // Discriminating, not decorative: the label's own center is (140,195), the row's is (200,200).
    // Retargeting `findAct.promotion` away from `hittable-ancestor-below-root` dispatches at the
    // label and this fails. The promoted row is hittable, so the response carries no annotation.
    await withIosContractDaemon(
      [runnerSnapshotEntry(nonHittableRowTree()), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(
          await daemon.callCommand('find', ['label', 'Notifications', 'focus']),
        );
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 200 });
        assert.equal(data.targetHittable, undefined);
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'nonHittable')[1]!,
  async () => {
    // The root itself: nothing to promote to, so the focused node keeps `hittable: false`.
    const tree = nonHittableButtonSnapshot().nodes;
    const entries = [runnerSnapshotEntry(tree), runnerTapEntry({})];
    await withIosContractDaemon([...entries, ...entries, runnerTypeEntry({})], async (daemon) => {
      const focused = assertRpcOk(await daemon.callCommand('find', ['label', 'Continue', 'focus']));
      const typed = assertRpcOk(
        await daemon.callCommand('find', ['label', 'Continue', 'type', 'hello']),
      );
      assert.deepEqual({ x: focused.x, y: focused.y }, { x: 60, y: 40 });
      assert.equal(typed.text, 'hello');
      for (const data of [focused, typed]) {
        assert.equal(data.targetHittable, false);
        assert.match(String(data.hint), /reports hittable: false, so this focus may have had no/);
      }
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

// A closed drawer item sits wholly left of the root viewport. A regular iOS capture never carries
// such a node, so these scenarios read with --raw, as a caller reaching one does.
const RAW = { snapshotRaw: true };
const DRAWER_TREE = closedDrawerSnapshot().nodes;

test(
  scenario('offscreen'),
  async () => {
    // The live read finds nothing, so the rescue cannot overturn the verdict, and the transcript
    // holds no tap or type entry.
    const entries = [
      runnerSnapshotEntry(DRAWER_TREE),
      runnerQuerySelectorEntry({ found: false, matchCount: 0 }),
    ];
    await withIosContractDaemon([...entries, ...entries], async (daemon) => {
      for (const action of [['focus'], ['type', 'hello']]) {
        const error = assertRpcError(
          await daemon.callCommand('find', ['label', 'Explore', ...action], RAW),
          500,
          'COMMAND_FAILED',
          /Ref @e2 is off-screen and not safe to focus/,
        );
        const details = readErrorDetails(error);
        assert.equal(details.reason, 'offscreen_ref');
        assert.equal(details.ref, 'e2');
        assert.deepEqual(details.rect, DRAWER_TREE[1]!.rect);
        assert.equal(details.dispatched, 'no');
        assert.match(String(error.hint), new RegExp(`re-run find to ${action[0]}`));
      }
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'offscreen')[1]!,
  async () => {
    // The #1542 rescue: a stale bulk tree says off-screen and non-hittable while the live probe
    // confirms a single match on screen and hittable, so focus lands at the live rect without a
    // stale non-hittable warning.
    const staleDrawerTree = DRAWER_TREE.map((node) =>
      node.index === 1 ? { ...node, hittable: false } : node,
    );
    const liveRect = { x: 20, y: 240, width: 300, height: 50 };
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(staleDrawerTree),
        runnerQuerySelectorEntry({
          found: true,
          matchCount: 1,
          hittable: true,
          rect: liveRect,
        }),
        runnerTapEntry({}),
      ],
      async (daemon, transcript) => {
        const data = assertRpcOk(
          await daemon.callCommand('find', ['label', 'Explore', 'focus'], RAW),
        );
        assert.deepEqual({ x: data.x, y: data.y }, { x: 170, y: 265 });
        assert.equal(data.targetHittable, undefined);
        assert.equal(data.hint, undefined);
        const queryCall = transcript.calls.find(
          (call) => call.command === 'ios.runner.querySelector',
        );
        const queryReq = queryCall?.request as Record<string, unknown> | undefined;
        assert.equal(queryReq?.hittabilityProbe, true);
        assert.equal(queryReq?.selectorKey, 'label');
        assert.equal(queryReq?.selectorValue, 'Explore');
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'offscreen')[2]!,
  async () => {
    // The ranking still runs before the refusal: an on-screen twin after the drawer item wins
    // without any live read.
    const twin = { ...DRAWER_TREE[1]!, index: 2, rect: { x: 20, y: 400, width: 300, height: 50 } };
    await withIosContractDaemon(
      [runnerSnapshotEntry([...DRAWER_TREE, twin]), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(
          await daemon.callCommand('find', ['label', 'Explore', 'focus'], RAW),
        );
        assert.deepEqual({ x: data.x, y: data.y }, { x: 170, y: 425 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'offscreen')[3]!,
  async () => {
    // A duplicate match on the derived label/id must fail closed so find type cannot rescue onto
    // a different control sharing the same label.
    await withIosContractDaemon(
      [runnerSnapshotEntry(DRAWER_TREE), runnerQuerySelectorEntry({ found: true, matchCount: 2 })],
      async (daemon) => {
        const error = assertRpcError(
          await daemon.callCommand('find', ['label', 'Explore', 'type', 'hello'], RAW),
          500,
          'COMMAND_FAILED',
          /Ref @e2 is off-screen and not safe to focus/,
        );
        const details = readErrorDetails(error);
        assert.equal(details.reason, 'offscreen_ref');
        assert.equal(details.dispatched, 'no');
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'offscreen')[4]!,
  async () => {
    // A role-qualified query cannot be re-verified by an id/label-only probe; transcript has no
    // querySelector, tap, or type entry so any rescue attempt fails assertComplete.
    await withIosContractDaemon([runnerSnapshotEntry(DRAWER_TREE)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['role=button label="Explore"', 'type', 'example'], RAW),
        500,
        'COMMAND_FAILED',
        /Ref @e2 is off-screen and not safe to focus/,
      );
      const details = readErrorDetails(error);
      assert.equal(details.reason, 'offscreen_ref');
      assert.equal(details.dispatched, 'no');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'parentOwnedTouchPoint')[0]!,
  async () => {
    // One scripted capture per request and no tap or type entry: a dispatch would consume an entry
    // the transcript lacks. `type` is here because its focus leg is the same seam.
    const tiled = fullyTiledParentSnapshot().nodes;
    await withIosContractDaemon(
      [runnerSnapshotEntry(tiled), runnerSnapshotEntry(tiled)],
      async (daemon) => {
        for (const action of [['focus'], ['type', 'hello']]) {
          const error = assertRpcError(
            await daemon.callCommand('find', ['label', 'Card', ...action]),
            500,
            'COMMAND_FAILED',
            /Ref @e2 has no parent-owned touch point/,
          );
          const details = readErrorDetails(error);
          assert.equal(details.reason, 'covered_by_interactive_descendants');
          assert.equal(details.ref, '@e2');
          assert.equal(details.competitorCount, 10);
          assert.equal(details.dispatched, 'no');
        }
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'parentOwnedTouchPoint')[1]!,
  async () => {
    // The closest negative: only a band across the card's center is an independent control, so the
    // parent still owns free space. Its center (200,200) would activate that child.
    await withIosContractDaemon(
      [runnerSnapshotEntry(partlyTiledCardTree()), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Card', 'focus']));
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 168 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

const nestedFieldScenario = (index: number): string =>
  scenarioNames(FIND_FOCUS_DISPATCH_COVERAGE, 'parentOwnedTouchPoint')[index]!;

test(
  nestedFieldScenario(2),
  async () => {
    // The field's center is (200,150). The labelled wrapper's free space is (200,118), where focus
    // would report success and the text would then go to whatever already held the focus.
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(labelledWrapperTree()),
        runnerTapEntry({}),
        runnerSnapshotEntry(labelledWrapperTree()),
        runnerTapEntry({}),
        runnerTypeEntry({}),
      ],
      async (daemon, transcript) => {
        const focused = assertRpcOk(await daemon.callCommand('find', ['label', 'Email', 'focus']));
        assert.deepEqual({ x: focused.x, y: focused.y }, { x: 200, y: 150 });

        assertRpcOk(await daemon.callCommand('find', ['label', 'Email', 'type', 'hello']));
        const dispatched = transcript.calls.slice(-2);
        assert.deepEqual(
          dispatched.map((call) => call.command),
          ['ios.runner.tap', 'ios.runner.type'],
        );
        const tap = dispatched[0]?.request as Record<string, unknown>;
        assert.deepEqual({ x: tap.x, y: tap.y }, { x: 200, y: 150 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(3),
  async () => {
    await withIosContractDaemon(
      [runnerSnapshotEntry(fieldFillingCellTree()), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Email', 'focus']));
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 122 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(4),
  async () => {
    await withIosContractDaemon(
      [runnerSnapshotEntry(labelBesideFieldTree()), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Email', 'focus']));
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 150 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(5),
  async () => {
    await withIosContractDaemon(
      [runnerSnapshotEntry(twoFieldsTree()), runnerSnapshotEntry(twoFieldsTree())],
      async (daemon) => {
        for (const action of [['focus'], ['type', 'hello']]) {
          const error = assertRpcError(
            await daemon.callCommand('find', ['label', 'Address', ...action]),
            500,
            'AMBIGUOUS_MATCH',
            /find matched @e2, which contains 2 text fields/,
          );
          assert.deepEqual(readErrorDetails(error).candidates, [
            '@e3 [text-field] "Street"',
            '@e4 [text-field] "City"',
          ]);
        }
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(6),
  async () => {
    // The closest negative to the refusal above: the same two fields, one of them disabled.
    const tree = twoFieldsTree().map((node) =>
      (node as { index: number }).index === 2
        ? { ...(node as object), enabled: false, hittable: false }
        : node,
    );
    await withIosContractDaemon([runnerSnapshotEntry(tree), runnerTapEntry({})], async (daemon) => {
      const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Address', 'focus']));
      assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 220 });
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(7),
  async () => {
    // The tab bar covers the field at the bottom of the form but leaves the form's own center clear.
    const tree = [
      { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } },
      {
        index: 1,
        parentIndex: 0,
        type: 'Other',
        label: 'Email',
        rect: { x: 0, y: 500, width: 390, height: 344 },
        hittable: true,
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'TextField',
        rect: { x: 16, y: 790, width: 140, height: 44 },
        hittable: true,
      },
      {
        index: 3,
        parentIndex: 0,
        type: 'TabBar',
        rect: { x: 0, y: 760, width: 390, height: 84 },
        hittable: true,
      },
    ];
    await withIosContractDaemon([runnerSnapshotEntry(tree)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Email', 'focus']),
        500,
        'COMMAND_FAILED',
        /Matched element @e3 is covered by another visible element and cannot be focused safely/,
      );
      const details = readErrorDetails(error);
      assert.equal(details.reason, 'target_covered');
      assert.equal(details.ref, '@e3');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(8),
  async () => {
    // The parent's center (200,530) clears the band; the field's center (200,620) does not.
    const frame = { x: 0, y: 583, width: 402, height: 291 };
    const tree = [
      { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 402, height: 874 } },
      {
        index: 1,
        parentIndex: 0,
        type: 'Other',
        label: 'Email',
        rect: { x: 20, y: 400, width: 360, height: 260 },
        hittable: true,
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'TextField',
        rect: { x: 32, y: 600, width: 336, height: 40 },
        hittable: true,
      },
    ];
    await withIosContractDaemon(
      [runnerSnapshotEntry(tree, { keyboard: { kind: 'visible', frame } })],
      async (daemon) => {
        const error = assertRpcError(
          await daemon.callCommand('find', ['label', 'Email', 'focus']),
          500,
          'COMMAND_FAILED',
          /Ref @e3 is behind the visible keyboard and cannot be focused safely/,
        );
        assert.equal(readErrorDetails(error).reason, 'tap_keyboard_occludes_target');
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(9),
  async () => {
    // iOS reports a disabled node non-hittable, so `find` promotes the named field to its parent. The
    // parent's only enabled field is a different one, and the text must not land there.
    const tree = namedFieldBesideSiblingTree({ enabled: false });
    await withIosContractDaemon([runnerSnapshotEntry(tree)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Notes', 'type', 'hello']),
        500,
        'COMMAND_FAILED',
        /Matched element @e3 is a disabled text field and cannot be focused/,
      );
      const details = readErrorDetails(error);
      assert.equal(details.reason, 'target_disabled');
      assert.equal(details.ref, '@e3');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(10),
  async () => {
    const tree = namedFieldBesideSiblingTree({ enabled: true });
    await withIosContractDaemon([runnerSnapshotEntry(tree), runnerTapEntry({})], async (daemon) => {
      const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Notes', 'focus']));
      assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 150 });
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(11),
  async () => {
    const tree = labelledWrapperTree().map((node) =>
      (node as { index: number }).index === 2
        ? { ...(node as object), enabled: false, hittable: false }
        : node,
    );
    await withIosContractDaemon([runnerSnapshotEntry(tree)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Email', 'focus']),
        500,
        'COMMAND_FAILED',
        /Matched element @e3 is a disabled text field and cannot be focused/,
      );
      assert.equal(readErrorDetails(error).reason, 'target_disabled');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(12),
  async () => {
    // One control reported twice: the search field and the text field it hosts.
    const tree = [
      APPLICATION_NODE,
      {
        index: 1,
        parentIndex: 0,
        type: 'Other',
        label: 'Search',
        rect: { x: 20, y: 100, width: 360, height: 80 },
        hittable: true,
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'SearchField',
        rect: { x: 32, y: 130, width: 336, height: 40 },
        hittable: true,
      },
      {
        index: 3,
        parentIndex: 2,
        type: 'TextField',
        rect: { x: 32, y: 130, width: 336, height: 40 },
        hittable: true,
      },
    ];
    await withIosContractDaemon([runnerSnapshotEntry(tree), runnerTapEntry({})], async (daemon) => {
      const data = assertRpcOk(await daemon.callCommand('find', ['label', 'Search', 'focus']));
      assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 150 });
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(13),
  async () => {
    // --raw keeps reported frames, so a scrolled-away field reaches this seam. It must not draw the
    // focus off screen, and it must not turn the visible field into an ambiguity.
    const form = {
      index: 1,
      parentIndex: 0,
      type: 'ScrollView',
      label: 'Form',
      rect: { x: 0, y: 100, width: 400, height: 600 },
      hittable: true,
    };
    const visibleField = {
      index: 2,
      parentIndex: 1,
      type: 'TextField',
      rect: { x: 32, y: 150, width: 336, height: 44 },
      hittable: true,
    };
    const scrolledAwayField = {
      index: 3,
      parentIndex: 1,
      type: 'TextField',
      rect: { x: 32, y: 1400, width: 336, height: 44 },
      hittable: false,
    };
    await withIosContractDaemon(
      [
        runnerSnapshotEntry([APPLICATION_NODE, form, visibleField, scrolledAwayField]),
        runnerTapEntry({}),
      ],
      async (daemon) => {
        const data = assertRpcOk(
          await daemon.callCommand('find', ['label', 'Form', 'focus'], { snapshotRaw: true }),
        );
        assert.deepEqual({ x: data.x, y: data.y }, { x: 200, y: 172 });
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  nestedFieldScenario(14),
  async () => {
    // Promotion climbs past the disabled field to the form, whose only enabled field is another one.
    const [application, form, field, sibling] = namedFieldBesideSiblingTree({ enabled: false }) as [
      object,
      object,
      object,
      object,
    ];
    const tree = [
      application,
      form,
      { ...field, label: undefined },
      {
        index: 3,
        parentIndex: 2,
        type: 'StaticText',
        label: 'Notes',
        rect: { x: 40, y: 140, width: 100, height: 20 },
        hittable: false,
      },
      { ...sibling, index: 4 },
    ];
    await withIosContractDaemon([runnerSnapshotEntry(tree)], async (daemon) => {
      const error = assertRpcError(
        await daemon.callCommand('find', ['label', 'Notes', 'type', 'hello']),
        500,
        'COMMAND_FAILED',
        /Matched element @e3 is a disabled text field and cannot be focused/,
      );
      assert.equal(readErrorDetails(error).reason, 'target_disabled');
    });
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenario('responseConstruction'),
  async () => {
    await withIosContractDaemon(
      [runnerSnapshotEntry(KEYBOARD_TREE), runnerTapEntry({})],
      async (daemon) => {
        const data = assertRpcOk(await daemon.callCommand('find', ['label', 'space', 'focus']));
        // The focus runtime's own payload, exactly: the point it dispatched plus its success text,
        // nothing hand-rolled on top and nothing pinnable — no `ref`/`refsGeneration` half of an
        // identity (ADR 0014 keeps mutating find's ref diagnostic-only, and the deleted fallback
        // means there is no `data.ref` at all to pin).
        assert.equal(data.message, 'Focused (202, 779)');
        assert.deepEqual(Object.keys(data).sort(), ['message', 'x', 'y']);
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  scenario('errorTaxonomy'),
  async () => {
    // Both arms of this route's failure taxonomy, refusing on one transcript with no tap entry:
    // the ambiguous refusal produced by the builder the `errorTaxonomy` cell names, and the
    // no-match refusal. A candidate-disclosure or message change here fails this scenario, which
    // is the cell's own evidence rather than the `disambiguation` scenario's.
    await withIosContractDaemon(
      [
        runnerSnapshotEntry(twinFormTree()),
        runnerSnapshotEntry(KEYBOARD_TREE),
        runnerSnapshotEntry(KEYBOARD_TREE),
        runnerSnapshotEntry(KEYBOARD_TREE),
      ],
      async (daemon) => {
        const ambiguous = assertRpcError(
          await daemon.callCommand('find', ['label', 'Form', 'focus']),
          500,
          'AMBIGUOUS_MATCH',
          /find matched 2 elements for label "Form"/,
        );
        assert.deepEqual(readErrorDetails(ambiguous).candidates, [
          '@e2 [button] "Form"',
          '@e3 [button] "Form"',
        ]);

        // A bare find is a click. Click and focus share resolveFindMatch, so this row also pins the
        // click no-match: neither sends anything. The read-only `exists` row takes the selector
        // runtime instead and must refuse the same way. Only the click hint points at the read form.
        const noMatchHints: unknown[] = [];
        for (const args of [
          ['label', 'Nowhere', 'focus'],
          ['Nowhere'],
          ['label', 'Nowhere', 'exists'],
        ]) {
          const noMatch = assertRpcError(
            await daemon.callCommand('find', args),
            500,
            'COMMAND_FAILED',
            /find did not match any element/,
          );
          assert.equal(readErrorDetails(noMatch).dispatched, 'no');
          noMatchHints.push(noMatch.hint);
        }
        const [focusHint, clickHint, existsHint] = noMatchHints;
        const { hint: noMatchHint } = findNoMatchRefusal().details;
        assert.equal(focusHint, noMatchHint);
        assert.equal(existsHint, noMatchHint);
        assert.ok(typeof clickHint === 'string' && clickHint.startsWith(noMatchHint));
        assert.match(clickHint, /find text "\.\.\." exists/);
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

test(
  'find-focus-dispatch keyboardOcclusion forwarding: find click hands the same band to the acting leaf',
  async () => {
    // `find click`/`fill` are not this row's path — they pre-resolve the node to `runtime-ref` — but
    // `preresolvedTarget`'s forwarding carries this capture's band to the leaf's guard, and the
    // comment there claims "the band this capture measured, not one it re-derives". Over a lifted
    // tree the refusal below can only come from that forwarded fact.
    const liftedTree = keyboardCoveredTabBarSnapshot({ keyboardLifted: true }).nodes;

    await withIosContractDaemon(
      [
        runnerSnapshotEntry(liftedTree, {
          keyboard: { kind: 'visible', frame: KEYBOARD_COVERED_BAND_RECT },
        }),
      ],
      async (daemon) => {
        const error = assertRpcError(
          await daemon.callCommand('find', ['label', 'Form', 'click']),
          500,
          'COMMAND_FAILED',
          /Ref @e2 is behind the visible keyboard and cannot be tapped safely/,
        );
        const details = readErrorDetails(error);
        assert.equal(details.reason, 'tap_keyboard_occludes_target');
        assert.deepEqual(details.keyboardFrame, KEYBOARD_COVERED_BAND_RECT);
      },
    );
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);

/** The wire's error envelope keeps the typed refusal details one level below its code and hint. */
function readErrorDetails(error: Record<string, unknown>): Record<string, unknown> {
  const details = error.details;
  assert.ok(details && typeof details === 'object', 'the error carries typed details');
  return details as Record<string, unknown>;
}
