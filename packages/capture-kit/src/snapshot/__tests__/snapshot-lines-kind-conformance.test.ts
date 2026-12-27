import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import type { SnapshotBackend, SnapshotProvenance } from '@agent-device/contracts/snapshot';
import {
  snapshotProducerFacts,
  type SnapshotProducerIdentity,
} from '@agent-device/contracts/snapshot-producers';
import { buildSnapshotDisplayLines, formatSnapshotLine } from '../snapshot-lines.ts';
import { buildSnapshotDiff } from '../snapshot-diff.ts';
import { buildSnapshotState } from '../../snapshot-state.ts';
import {
  annotateIosTabOwnership,
  attachRefs,
  type RawSnapshotNode,
  type SnapshotRoleDialect,
} from '@agent-device/kernel/snapshot';

/**
 * #2656: `kind` on a structured snapshot node must be the exact role the text presenter prints for
 * that node, on every platform vocabulary: the presenter prints the kind construction published.
 * This feeds one iOS and one Android fixture tree through the production `attachRefs`
 * construction path and the production text line formatter, then asserts the two never disagree.
 */

const IOS_FIXTURE: RawSnapshotNode[] = [
  { index: 0, type: 'XCUIElementTypeApplication', label: 'Checkout' },
  { index: 1, type: 'XCUIElementTypeButton', label: 'Continue', parentIndex: 0 },
  { index: 2, type: 'XCUIElementTypeStaticText', label: 'Order total', parentIndex: 0 },
  { index: 3, type: 'XCUIElementTypeTextField', label: 'Promo code', parentIndex: 0 },
];

const ANDROID_FIXTURE: RawSnapshotNode[] = [
  { index: 0, type: 'android.widget.FrameLayout', parentIndex: undefined },
  { index: 1, type: 'android.widget.Button', label: 'Send code', parentIndex: 0 },
  { index: 2, type: 'android.widget.TextView', label: 'Order total', parentIndex: 0 },
  { index: 3, type: 'android.widget.EditText', label: 'Promo code', parentIndex: 0 },
];

function assertKindMatchesPresentedRole(fixture: RawSnapshotNode[], expected: string[]): void {
  const attached = attachRefs(fixture);
  assert.deepEqual(
    attached.map((node) => node.kind),
    expected,
  );
  for (const node of attached) {
    const line = formatSnapshotLine(node, 0, false);
    const presentedRole = /^@?\S*\s*\[([^\]]+)\]/.exec(line)?.[1];
    assert.equal(node.kind, presentedRole, `kind mismatch for ${node.type}: line was "${line}"`);
  }
}

test('kind equals the presenter role for every node of an iOS fixture tree', () => {
  assertKindMatchesPresentedRole(IOS_FIXTURE, ['application', 'button', 'text', 'text-field']);
});

test('kind equals the presenter role for every node of an Android fixture tree', () => {
  assertKindMatchesPresentedRole(ANDROID_FIXTURE, ['group', 'button', 'text', 'text-field']);
});

type RoleGoldenCase = {
  id: string;
  dialect: SnapshotRoleDialect | null;
  producer: SnapshotProducerIdentity;
  nodes: RawSnapshotNode[];
  expectedKinds: string[];
};

const ROLE_GOLDEN_CASES = (
  JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        '../../../../../contracts/fixtures/snapshot-role-vocabulary.json',
      ),
      'utf8',
    ),
  ) as { cases: RoleGoldenCase[] }
).cases;

const BACKEND_BY_DIALECT = {
  apple: 'xctest',
  android: 'android',
  macos: 'macos-helper',
  web: 'web',
  linux: 'linux-atspi',
  harmonyos: 'harmonyos-arkui',
} as const satisfies Record<SnapshotRoleDialect, SnapshotBackend>;

/**
 * #3531: the role goldens through snapshot-state construction (raw, so no node is pruned), the
 * text presenter and the diff comparison. An Apple tree first takes the acquisition-time tab
 * ownership the iOS engine proves before projection.
 */
test.each(ROLE_GOLDEN_CASES)(
  '$id: kind, the line role and the diff line agree with the golden',
  (testCase) => {
    const backend = testCase.dialect === null ? undefined : BACKEND_BY_DIALECT[testCase.dialect];
    const channels: readonly string[] | undefined = snapshotProducerFacts(
      testCase.producer,
    )?.channels;
    if (backend !== undefined) {
      assert.ok(channels?.includes(backend), `${testCase.producer} arrives on ${backend}`);
    }
    const provenance =
      backend === undefined ? {} : ({ backend, producer: testCase.producer } as SnapshotProvenance);
    const acquired =
      testCase.dialect === 'apple' ? annotateIosTabOwnership(testCase.nodes) : testCase.nodes;
    const { nodes } = buildSnapshotState(
      { nodes: acquired, ...provenance },
      { snapshotRaw: true, snapshotDepth: undefined, snapshotInteractiveOnly: undefined },
    );
    assert.deepEqual(
      nodes.map((node) => node.kind),
      testCase.expectedKinds,
    );
    const diffLines = buildSnapshotDiff([], nodes, { flatten: true }).lines;
    for (const [position, node] of nodes.entries()) {
      const line = formatSnapshotLine(node, 0, false);
      const lineRole = /^@?\S*\s*\[([^\]]+)\]/.exec(line)?.[1];
      assert.equal(lineRole, node.kind, `line role for ${node.type}`);
      assert.equal(diffLines[position]?.text, line, `diff line for ${node.type}`);
    }
  },
);

// The text presenter drops an unlabeled `group` line. A node that printed a ref line before #3531
// keeps it: only classes whose released spelling was already `group` resolve to `group`.
test.each<
  [dialect: SnapshotRoleDialect, facts: Omit<RawSnapshotNode, 'index'>, line: string | undefined]
>([
  ['web', { type: 'generic' }, '@e1 [generic]'],
  ['android', { type: 'androidx.compose.ui.platform.ComposeView' }, '@e1 [composeview]'],
  [
    'android',
    { type: 'androidx.compose.ui.viewinterop.ViewFactoryHolder' },
    '@e1 [viewfactoryholder]',
  ],
  ['android', { type: 'androidx.cardview.widget.CardView', clickable: true }, '@e1 [cardview]'],
  ['apple', { type: 'Container' }, '@e1 [container]'],
  [
    'apple',
    {
      type: 'Other',
      iosValueSemantics: {
        source: 'react-native-ios-value-heuristic',
        encoding: 'en',
        role: 'viewgroup',
      },
    },
    '@e1 [other]',
  ],
  ['macos', { type: 'AXGroup' }, '@e1 [axgroup]'],
  ['macos', { type: 'AXSplitGroup' }, '@e1 [axsplitgroup]'],
  ['harmonyos', { type: 'Column' }, '@e1 [column]'],
  ['harmonyos', { type: 'Row' }, '@e1 [row]'],
  ['apple', { type: 'Group' }, undefined],
])('an unlabeled %s %j keeps the ref line it printed before #3531', (dialect, facts, line) => {
  const nodes = attachRefs([{ index: 0, depth: 0, ...facts }], 'dense', dialect);
  assert.deepEqual(
    buildSnapshotDisplayLines(nodes).map((displayLine) => displayLine.text),
    line === undefined ? [] : [line],
  );
});
