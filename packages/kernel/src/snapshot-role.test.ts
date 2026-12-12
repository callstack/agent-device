import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import {
  annotateIosTabOwnership,
  isStaticTextNode,
  legacySnapshotRoleSpelling,
  resolveSnapshotRole,
  type RawSnapshotNode,
  type SnapshotRoleDialect,
} from './snapshot.ts';

type RoleGoldenCase = {
  id: string;
  dialect: SnapshotRoleDialect | null;
  nodes: RawSnapshotNode[];
  expectedKinds: string[];
  expectedTabOwners?: (string | null)[];
};

type RoleGolden = {
  version: number;
  legacySpellings: { type: string; spelling: string }[];
  cases: RoleGoldenCase[];
};

const golden = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../contracts/fixtures/snapshot-role-vocabulary.json'),
    'utf8',
  ),
) as RoleGolden;

function acquire(testCase: RoleGoldenCase): RawSnapshotNode[] {
  return testCase.dialect === 'apple' ? annotateIosTabOwnership(testCase.nodes) : testCase.nodes;
}

test('the role golden table is version 1 and every case id is unique', () => {
  assert.equal(golden.version, 1);
  assert.equal(new Set(golden.cases.map((testCase) => testCase.id)).size, golden.cases.length);
});

test.each(golden.legacySpellings)(
  'the released type-only spelling of $type stays $spelling',
  ({ type, spelling }) => {
    assert.equal(legacySnapshotRoleSpelling(type), spelling);
  },
);

test.each(golden.cases)('$id resolves every node to its golden kind', (testCase) => {
  const dialect = testCase.dialect ?? undefined;
  assert.deepEqual(
    acquire(testCase).map((node) => resolveSnapshotRole(node, dialect)),
    testCase.expectedKinds,
  );
});

test.each(golden.cases.filter((testCase) => testCase.expectedTabOwners))(
  '$id acquires exactly the golden tab ownership',
  (testCase) => {
    assert.deepEqual(
      annotateIosTabOwnership(testCase.nodes).map((node) => node.roleContext?.tabOwner ?? null),
      testCase.expectedTabOwners,
    );
  },
);

test.each(golden.cases)('$id leaves the acquired evidence verbatim', (testCase) => {
  const before = structuredClone(testCase.nodes);
  const acquired = acquire(testCase);
  assert.deepEqual(testCase.nodes, before);
  assert.deepEqual(
    acquired.map(({ roleContext: _roleContext, ...evidence }) => evidence),
    before.map(({ roleContext: _roleContext, ...evidence }) => evidence),
  );
});

test('a node with no evidence keeps the released element spelling', () => {
  assert.equal(resolveSnapshotRole({}), 'element');
});

test.each([
  ['iOS static text', { type: 'StaticText' }, true],
  ['iOS heading-flagged static text', { type: 'StaticText', heading: true }, true],
  ['Android heading-flagged text view', { type: 'android.widget.TextView', heading: true }, true],
  ['header-traited button', { type: 'Button', heading: true }, false],
  ['header-traited container', { type: 'Other', heading: true }, false],
  ['editable text view', { type: 'TextView', editable: true }, false],
] as const)('%s is static text: %s', (_name, node, expected) => {
  assert.equal(isStaticTextNode({ index: 0, ...node }), expected);
});

test.each(golden.cases)(
  '$id resolves group only where the released spelling was group',
  (testCase) => {
    const dialect = testCase.dialect ?? undefined;
    for (const node of acquire(testCase)) {
      if (resolveSnapshotRole(node, dialect) !== 'group') continue;
      assert.equal(
        legacySnapshotRoleSpelling(node.type ?? ''),
        'group',
        `${testCase.id} ${node.type}`,
      );
    }
  },
);
