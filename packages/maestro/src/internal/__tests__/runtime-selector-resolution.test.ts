import { expect, test } from 'vitest';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { MaestroSelector } from '../program-ir.ts';
import { createMaestroSnapshotResolver } from '../runtime-selector-resolution.ts';
import type { MaestroPositionRelation } from '../runtime-target-position.ts';
import { matchMaestroCandidatesWithResolver } from '../runtime-target-ranking.ts';
import { resolveMaestroTargetFromSnapshot } from '../runtime-targets.ts';
import { makeSnapshot } from './runtime-target-fixtures.ts';

test('computes recursive selector sets once per snapshot instead of once per candidate', () => {
  const candidates: SnapshotNode[] = Array.from({ length: 128 }, (_, offset) => ({
    index: offset + 2,
    ref: `candidate-${offset}`,
    identifier: 'candidate',
    parentIndex: 0,
    rect: { x: 20, y: 200 + offset, width: 40, height: 30 },
  }));
  const snapshot = makeSnapshot([
    { index: 0, identifier: 'container', rect: { x: 0, y: 0, width: 320, height: 600 } },
    {
      index: 1,
      identifier: 'anchor',
      parentIndex: 0,
      rect: { x: 20, y: 100, width: 40, height: 30 },
    },
    ...candidates,
  ]);
  const childOf = { id: 'container' };
  const below = { id: 'anchor' };
  const selector: MaestroSelector = { id: 'candidate', childOf, below };
  const computedSelectors: MaestroSelector[] = [];
  const computedPositions: Array<[MaestroPositionRelation, MaestroSelector]> = [];
  let nodeMapBuilds = 0;
  const resolver = createMaestroSnapshotResolver(snapshot, {
    onNodeMapBuilt: () => nodeMapBuilds++,
    onSelectorComputed: (computed) => computedSelectors.push(computed),
    onPositionComputed: (relation, anchor) => computedPositions.push([relation, anchor]),
  });

  expect(resolver.resolve(selector).matches.map((node) => node.index)).toEqual(
    candidates.map((node) => node.index),
  );
  expect(nodeMapBuilds).toBe(1);
  expect(computedSelectors).toEqual([selector, childOf, below]);
  expect(computedPositions).toEqual([['below', below]]);

  resolver.resolve(selector);
  expect(computedSelectors).toHaveLength(3);
  expect(computedPositions).toHaveLength(1);
});

test('rejects cyclic selector graphs explicitly', () => {
  const selector: MaestroSelector = { id: 'candidate' };
  selector.childOf = selector;
  const resolver = createMaestroSnapshotResolver(makeSnapshot([]));

  expect(() => resolver.resolve(selector)).toThrow(/cannot contain cycles/);
});

test('matches a complete interior multiline span before ordered target selection', () => {
  const snapshot = makeSnapshot([
    { index: 0, label: 'prefix\nstart\nmiddle\nend\nsuffix' },
    { index: 1, label: 'start\nend' },
  ]);
  const resolver = createMaestroSnapshotResolver(snapshot);

  expect(
    resolver.resolve({ text: 'start.*end', index: 0 }).indexed.map((node) => node.index),
  ).toEqual([0]);
});

test('a nonmatching multiline node does not prevent a later confirmed selector match', () => {
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: 'Welcome back\nPlease log in' },
      { index: 1, label: 'Sign in' },
    ]),
  );
  expect(resolver.resolve({ text: '.*Sign in.*' }).matches.map((node) => node.index)).toEqual([1]);
});

test('action resolution ignores an unrelated multiline value within the regex length limit', () => {
  const terms = 'Please read the terms and conditions before continuing to checkout.\n';
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: terms.repeat(45) },
      { index: 1, label: 'Sign in' },
    ]),
  );

  const match = resolver.resolve({ text: 'Sign (in|up).*' });
  expect(match.matches.map((node) => node.index)).toEqual([1]);
});

test('action resolution skips line starts that share only the first literal character', () => {
  const snapshot = makeSnapshot([
    { index: 0, label: 'Shipping info\n'.repeat(800) },
    { index: 1, label: 'Sign in', rect: { x: 0, y: 0, width: 40, height: 20 } },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: 'Sign (in|up).*' } }, 'android'),
  ).toMatchObject({ ok: true, node: { index: 1 } });
});

test('an exact long selector checks every candidate before refusing regex execution', () => {
  const pattern = `Total: 12.5 ${'x'.repeat(300)}`;
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: `${pattern} extra` },
      { index: 1, label: ` ${pattern} ` },
    ]),
  );
  expect(resolver.resolve({ text: pattern }).matches.map((node) => node.index)).toEqual([1]);
  expect(() => resolver.resolve({ text: `${pattern} missing` })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('a long pattern requires one candidate to satisfy every selector field', () => {
  const pattern = `Total: 12.5 ${'x'.repeat(300)}`;
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: pattern, enabled: false },
      { index: 1, label: `${pattern} extra`, enabled: true },
    ]),
  );
  expect(() => resolver.resolve({ text: pattern, enabled: true })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('a long pattern requires an exact match within the selected parent', () => {
  const pattern = `Total: 12.5 ${'x'.repeat(300)}`;
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, identifier: 'summary' },
      { index: 1, label: pattern, parentIndex: 0 },
      { index: 2, identifier: 'details' },
      { index: 3, label: `${pattern} extra`, parentIndex: 2 },
      { index: 4, identifier: 'empty' },
    ]),
  );

  expect(
    resolver
      .resolve({ text: pattern, childOf: { id: 'summary' } })
      .matches.map((node) => node.index),
  ).toEqual([1]);
  expect(resolver.resolve({ text: pattern, childOf: { id: 'empty' } }).matches).toEqual([]);
  expect(() => resolver.resolve({ text: pattern, childOf: { id: 'details' } })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('an empty relation scope skips later relations with uncertain matches', () => {
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, identifier: 'empty' },
      { index: 1, identifier: 'orders' },
      { index: 2, label: 'Order pending', textClipped: true, parentIndex: 1 },
    ]),
  );
  const uncertain = { text: 'Order.*ready' };

  expect(resolver.resolve({ childOf: { id: 'empty' }, containsChild: uncertain }).matches).toEqual(
    [],
  );
  expect(resolver.resolve({ containsDescendants: [{ id: 'missing' }, uncertain] }).matches).toEqual(
    [],
  );
  expect(resolver.resolve({ containsDescendants: [uncertain, { id: 'missing' }] }).matches).toEqual(
    [],
  );
  expect(() => resolver.resolve({ containsChild: uncertain })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('ranking reuses the parent result after a definite relation miss', () => {
  const childOf = { text: 'Summary' };
  const computed: MaestroSelector[] = [];
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: 'Summ', textClipped: true },
      { index: 1, identifier: 'row', parentIndex: 0 },
    ]),
    { onSelectorComputed: (selector) => computed.push(selector) },
  );

  expect(
    matchMaestroCandidatesWithResolver({ childOf, containsChild: { id: 'missing' } }, resolver)
      .matches,
  ).toEqual([]);
  expect(computed.filter((selector) => selector === childOf)).toHaveLength(1);
});

test('a definite leaf ID miss discards uncertainty from an otherwise viable relation', () => {
  const snapshot = makeSnapshot([
    { index: 0, label: 'Summ', textClipped: true },
    { index: 1, identifier: 'row', parentIndex: 0 },
  ]);
  const childOf = { text: 'Summary' };

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { id: 'missing', childOf } }, 'android'),
  ).toMatchObject({
    ok: false,
    failureReason: 'selector-did-not-match',
    evidence: { matched: false },
  });
  expect(() =>
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { id: 'row', childOf } }, 'android'),
  ).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test.each(['containsChild', 'containsDescendants'] as const)(
  '%s only retains uncertainty in the subtree with the clipped source',
  (relation) => {
    const resolver = createMaestroSnapshotResolver(
      makeSnapshot([
        { index: 0, identifier: 'summary' },
        { index: 1, label: 'Ready', parentIndex: 0 },
        { index: 2, identifier: 'archive' },
        { index: 3, label: 'Rea', textClipped: true, parentIndex: 2 },
      ]),
    );
    const nested = { text: 'Ready' };
    const scope =
      relation === 'containsChild' ? { containsChild: nested } : { containsDescendants: [nested] };

    expect(resolver.resolve({ id: 'summary', ...scope }).matches.map((node) => node.index)).toEqual(
      [0],
    );
    expect(() => resolver.resolve({ id: 'archive', ...scope })).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
      }),
    );
  },
);

test('nested indexed relations retain only possible selections in their scope', () => {
  const rect = (y: number) => ({ x: 0, y, width: 40, height: 20 });
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: 'Summary', rect: rect(0) },
      { index: 1, identifier: 'confirmed', parentIndex: 0, rect: rect(20) },
      { index: 2, label: 'Summ', textClipped: true, rect: rect(100) },
      { index: 3, identifier: 'possible', parentIndex: 2, rect: rect(120) },
    ]),
  );

  expect(
    resolver.resolve({ childOf: { text: 'Summary', index: 0 } }).matches.map((node) => node.index),
  ).toEqual([1]);
  expect(
    resolver.resolve({ id: 'confirmed', childOf: { text: 'Summary', index: 1 } }).matches,
  ).toEqual([]);
  expect(() =>
    resolver.resolve({ id: 'possible', childOf: { text: 'Summary', index: 1 } }),
  ).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('positional uncertainty only reaches candidates on the applicable side', () => {
  const rect = (y: number) => ({ x: 0, y, width: 40, height: 20 });
  const resolver = createMaestroSnapshotResolver(
    makeSnapshot([
      { index: 0, label: 'Summ', textClipped: true, rect: rect(100) },
      { index: 1, identifier: 'above', rect: rect(20) },
      { index: 2, identifier: 'below', rect: rect(150) },
    ]),
  );
  const below = { text: 'Summary' };

  expect(resolver.resolve({ id: 'above', below }).matches).toEqual([]);
  expect(() => resolver.resolve({ id: 'below', below })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('clipped field text leaves matching uncertain while complete fields still decide', () => {
  const resolver = createMaestroSnapshotResolver({
    ...makeSnapshot([
      {
        index: 0,
        label: 'Order is',
        value: 'Order is',
        identifier: 'order-status',
        contentDescription: 'Order status',
        textClipped: true,
        enabled: false,
      },
    ]),
    truncated: false,
  });

  for (const text of ['Order is ready', 'Order is']) {
    expect(() => resolver.resolve({ text })).toThrow(
      expect.objectContaining({
        details: { reason: 'maestro_selector_regex_indeterminate', retriable: false },
      }),
    );
  }
  expect(resolver.resolve({ text: 'Order status' }).matches.map((node) => node.index)).toEqual([0]);
  expect(resolver.resolve({ text: 'order-status' }).matches.map((node) => node.index)).toEqual([0]);
  expect(resolver.resolve({ id: 'order-status' }).matches.map((node) => node.index)).toEqual([0]);
  expect(resolver.resolve({ text: 'Order is ready', enabled: true }).matches).toEqual([]);
});

test('a confirmed unindexed match wins over uncertainty but an index still refuses', () => {
  const snapshot = makeSnapshot([
    { index: 0, label: 'Header\n'.repeat(10_000) },
    { index: 1, label: 'Ready' },
    { index: 2, label: 'Header\n'.repeat(10_000), identifier: 'Ready' },
  ]);
  const resolver = createMaestroSnapshotResolver(
    snapshot,
    {},
    { confirmedUnindexedExistence: true },
  );
  expect(resolver.resolve({ text: '.*Ready' }).matches.map((node) => node.index)).toEqual([1, 2]);
  expect(() => resolver.resolve({ text: '.*Ready', index: 0 })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
  expect(() => createMaestroSnapshotResolver(snapshot).resolve({ text: '.*Ready' })).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('resolves containment through array-offset parent links with non-contiguous indexes', () => {
  const snapshot = makeSnapshot([
    { index: 10, identifier: 'container' },
    { index: 20, identifier: 'middle', parentIndex: 0 },
    { index: 30, identifier: 'direct', parentIndex: 0 },
    { index: 40, identifier: 'nested', parentIndex: 1 },
  ]);
  const resolver = createMaestroSnapshotResolver(snapshot);

  expect(
    resolver
      .resolve({
        id: 'container',
        containsChild: { id: 'direct' },
        containsDescendants: [{ id: 'nested' }],
      })
      .indexed.map((node) => node.index),
  ).toEqual([10]);
  expect(
    resolver
      .resolve({ id: 'nested', childOf: { id: 'container' } })
      .indexed.map((node) => node.index),
  ).toEqual([40]);
});
