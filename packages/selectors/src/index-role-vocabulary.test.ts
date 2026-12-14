// #3531: the shared role goldens at the public construction and selector boundary. Each case goes
// through production acquisition (`annotateIosTabOwnership` for Apple trees), construction
// (`attachRefs` with the producer dialect), the text presenter and `role=` selector matching, so
// the published kind, the bracket role and the selector vocabulary cannot disagree.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import {
  annotateIosTabOwnership,
  attachRefs,
  type RawSnapshotNode,
  type SnapshotRoleDialect,
} from '@agent-device/kernel/snapshot';
import { formatSnapshotLine } from '@agent-device/capture-kit/snapshot-lines';
import { parseSelectorChain } from './internal/parse.ts';
import { listSelectorChainMatches } from './internal/resolve.ts';

type RoleGoldenCase = {
  id: string;
  dialect: SnapshotRoleDialect | null;
  nodes: RawSnapshotNode[];
  expectedKinds: string[];
  selectorCases?: { selector: string; indexes: number[] }[];
};

const golden = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../contracts/fixtures/snapshot-role-vocabulary.json'),
    'utf8',
  ),
) as { cases: RoleGoldenCase[] };

const PLATFORM_BY_DIALECT = {
  apple: 'ios',
  android: 'android',
  macos: 'macos',
  web: 'web',
  linux: 'linux',
  harmonyos: 'harmonyos',
} as const;

function construct(testCase: RoleGoldenCase) {
  const acquired =
    testCase.dialect === 'apple' ? annotateIosTabOwnership(testCase.nodes) : testCase.nodes;
  return attachRefs(acquired, 'dense', testCase.dialect ?? undefined);
}

test.each(golden.cases)(
  '$id publishes the golden kind and prints it as the line role',
  (testCase) => {
    const nodes = construct(testCase);
    assert.deepEqual(
      nodes.map((node) => node.kind),
      testCase.expectedKinds,
    );
    for (const node of nodes) {
      const presented = /^@\S+ \[([^\]]+)\]/.exec(formatSnapshotLine(node, 0, false))?.[1];
      assert.equal(presented, node.kind, `line role for ${node.type}`);
    }
  },
);

test.each(golden.cases.filter((testCase) => testCase.selectorCases))(
  '$id matches role= by canonical kind and node-scoped historical spellings',
  (testCase) => {
    const nodes = construct(testCase);
    const platform = PLATFORM_BY_DIALECT[testCase.dialect ?? 'apple'];
    for (const { selector, indexes } of testCase.selectorCases!) {
      const matched = listSelectorChainMatches(nodes, parseSelectorChain(selector), { platform });
      assert.deepEqual(matched?.matchedNodes.map((node) => node.index) ?? [], indexes, selector);
    }
  },
);
