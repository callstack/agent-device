import { expect, test } from 'vitest';
import { resolveMaestroTargetFromSnapshot } from '../runtime-targets.ts';
import { makeSnapshot } from './runtime-target-fixtures.ts';

test('typed target resolution returns target geometry and structured evidence', () => {
  const snapshot = makeSnapshot([
    {
      index: 1,
      type: 'Button',
      identifier: 'continue',
      label: 'Continue',
      rect: { x: 24, y: 100, width: 180, height: 48 },
      enabled: true,
      selected: false,
    },
  ]);

  const result = resolveMaestroTargetFromSnapshot(
    snapshot,
    { selector: { id: 'continue', enabled: true } },
    'ios',
  );

  expect(result).toMatchObject({
    ok: true,
    node: { index: 1 },
    rect: { x: 24, y: 100, width: 180, height: 48 },
    matches: 1,
    evidence: {
      selector: { id: 'continue', enabled: true },
      matched: true,
      visible: true,
      candidateCount: 1,
      ref: 'e1',
    },
  });
});

test('recursive tree selectors enforce direct children and descendants', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 320, height: 640 } },
    { index: 1, identifier: 'card', parentIndex: 0, rect: { x: 0, y: 0, width: 300, height: 200 } },
    { index: 2, identifier: 'direct', parentIndex: 1, rect: { x: 4, y: 4, width: 80, height: 40 } },
    { index: 3, identifier: 'nested', parentIndex: 2, rect: { x: 8, y: 8, width: 80, height: 40 } },
  ]);
  expect(
    resolveMaestroTargetFromSnapshot(
      snapshot,
      {
        selector: {
          id: 'card',
          containsChild: { id: 'direct' },
          containsDescendants: [{ id: 'nested' }],
        },
      },
      'android',
    ),
  ).toMatchObject({ ok: true, node: { index: 1 } });
  expect(
    resolveMaestroTargetFromSnapshot(
      snapshot,
      {
        selector: { id: 'card', containsChild: { id: 'nested' } },
      },
      'android',
    ),
  ).toMatchObject({ ok: false });
});

test('typed target resolution applies typed childOf and reports structured misses', () => {
  const snapshot = makeSnapshot([
    { index: 1, identifier: 'row', rect: { x: 0, y: 0, width: 320, height: 80 } },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Delete',
      rect: { x: 220, y: 16, width: 64, height: 48 },
    },
  ]);

  const result = resolveMaestroTargetFromSnapshot(
    snapshot,
    { selector: { text: 'Delete', childOf: { id: 'row' } } },
    'android',
  );
  const missingParent = resolveMaestroTargetFromSnapshot(
    snapshot,
    { selector: { text: 'Delete', childOf: { id: 'missing' } } },
    'android',
  );

  expect(result).toMatchObject({ ok: true, node: { index: 2 }, evidence: { candidateCount: 1 } });
  expect(missingParent).toMatchObject({
    ok: false,
    message: 'Maestro childOf parent did not match.',
    evidence: { matched: false, visible: false, candidateCount: 0 },
  });
});

test('typed childOf reports a scoped miss when only an outside child matches', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 320, height: 640 } },
    { index: 1, parentIndex: 0, identifier: 'row', rect: { x: 0, y: 0, width: 320, height: 80 } },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Delete',
      rect: { x: 220, y: 96, width: 64, height: 48 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(
      snapshot,
      { selector: { text: 'Delete', childOf: { id: 'row' } } },
      'android',
    ),
  ).toMatchObject({
    ok: false,
    message: 'Maestro selector did not match.',
    evidence: { matched: false, visible: false, candidateCount: 0 },
  });
});

test('reports an out-of-range index as its own typed failure instead of a visible miss', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 320, height: 640 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Not Now',
      rect: { x: 16, y: 500, width: 120, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Not Now',
      rect: { x: 16, y: 560, width: 120, height: 44 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(
      snapshot,
      { selector: { text: 'Not Now', index: 2 } },
      'android',
    ),
  ).toMatchObject({
    ok: false,
    failureReason: 'index-out-of-range',
    message: 'Maestro selector matched 2 visible element(s); index 2 is out of range.',
    evidence: { matched: true, visible: true, candidateCount: 2 },
  });
});

test('reports matched-but-invisible targets with a typed no-visible-match reason', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 320, height: 640 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Hidden',
      rect: { x: 16, y: 500, width: 120, height: 44 },
      visibleToUser: false,
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: 'Hidden' } }, 'android'),
  ).toMatchObject({
    ok: false,
    failureReason: 'no-visible-match',
    message: 'Maestro selector matched 1 element(s), but none were visible.',
    evidence: { matched: true, visible: false, candidateCount: 1 },
  });
});

test('a hidden confirmed match cannot hide uncertainty in a visible observation candidate', () => {
  const snapshot = makeSnapshot([
    { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 320, height: 640 } },
    {
      index: 1,
      parentIndex: 0,
      label: 'Ready',
      rect: { x: 16, y: 20, width: 120, height: 44 },
      visibleToUser: false,
    },
    {
      index: 2,
      parentIndex: 0,
      label: 'Header\n'.repeat(10_000),
      rect: { x: 16, y: 80, width: 120, height: 44 },
    },
  ]);

  expect(() =>
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: '.*Ready' } }, 'android', {
      confirmedUnindexedExistence: true,
    }),
  ).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );

  const visibleMatch = makeSnapshot([
    snapshot.nodes[0]!,
    { ...snapshot.nodes[1]!, visibleToUser: true },
    snapshot.nodes[2]!,
  ]);
  expect(
    resolveMaestroTargetFromSnapshot(visibleMatch, { selector: { text: '.*Ready' } }, 'android', {
      confirmedUnindexedExistence: true,
    }),
  ).toMatchObject({ ok: true, node: { index: 1 } });
  expect(() =>
    resolveMaestroTargetFromSnapshot(visibleMatch, { selector: { text: '.*Ready' } }, 'android'),
  ).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('keeps Maestro-visible app content matchable while a React Native overlay is present', () => {
  const snapshot = makeSnapshot([
    {
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 393, height: 852 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Other',
      label: 'Try Again',
      rect: { x: 149, y: 464, width: 94, height: 49 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Other',
      label: 'Log 1 of 1',
      rect: { x: 0, y: 0, width: 393, height: 852 },
    },
    {
      index: 3,
      parentIndex: 2,
      type: 'Other',
      label: 'Dismiss',
      rect: { x: 0, y: 770, width: 196, height: 48 },
    },
    {
      index: 4,
      parentIndex: 2,
      type: 'Other',
      label: 'Minimize',
      rect: { x: 196, y: 770, width: 197, height: 48 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: 'Try Again' } }, 'ios'),
  ).toMatchObject({
    ok: true,
    node: { index: 1 },
    evidence: { matched: true, visible: true, candidateCount: 1 },
  });
});

test('iOS target resolution selects a matching leaf through duplicate accessibility wrappers', () => {
  const snapshot = makeSnapshot([
    {
      index: 0,
      depth: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 393, height: 852 },
    },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'Other',
      label: 'Article',
      rect: { x: 0, y: 97, width: 393, height: 48 },
    },
    {
      index: 2,
      depth: 2,
      parentIndex: 1,
      type: 'ScrollView',
      label: 'Article',
      rect: { x: 0, y: 97, width: 393, height: 48 },
    },
    {
      index: 3,
      depth: 3,
      parentIndex: 2,
      type: 'Other',
      label: 'Article',
      rect: { x: -13.666, y: 97, width: 560, height: 48 },
    },
    {
      index: 4,
      depth: 4,
      parentIndex: 3,
      type: 'Other',
      label: 'Article',
      rect: { x: -3.666, y: 97, width: 120, height: 48 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: 'Article' } }, 'ios'),
  ).toMatchObject({
    ok: true,
    node: { index: 4 },
    rect: { x: -3.666, y: 97, width: 120, height: 48 },
    matches: 1,
  });
});

test('iOS target resolution preserves distinct nested controls matched by one expression', () => {
  const snapshot = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      label: 'Save row',
      rect: { x: 16, y: 100, width: 200, height: 48 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save action',
      rect: { x: 136, y: 100, width: 80, height: 48 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(snapshot, { selector: { text: 'Save.*', index: 1 } }, 'ios'),
  ).toMatchObject({ ok: true, node: { index: 1 }, matches: 2 });
});

test('iOS target resolution keeps semantic identity bound to presented geometry', () => {
  const semanticSnapshot = makeSnapshot([
    {
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 393, height: 852 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Save',
      rect: { x: 0, y: 100, width: 80, height: 48 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Save',
      rect: { x: 200, y: 100, width: 80, height: 48 },
    },
  ]);
  const presentationSnapshot = makeSnapshot([
    semanticSnapshot.nodes[0]!,
    { ...semanticSnapshot.nodes[2]!, index: 1 },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(
      semanticSnapshot,
      { selector: { text: 'Save' }, allowAtomicSelectorDispatch: true },
      'ios',
      {
        interactiveBounds: true,
        presentation: {
          snapshot: presentationSnapshot,
          presentedIndexesBySourceIndex: new Map([
            [0, [0]],
            [1, []],
            [2, [1]],
          ]),
        },
      },
    ),
  ).toMatchObject({
    ok: true,
    node: { index: 2 },
    rect: { x: 200, y: 100, width: 80, height: 48 },
    dispatchCandidates: 1,
  });
});

test('iOS target resolution uses one presented candidate universe for geometry and dispatch', () => {
  const semanticSnapshot = makeSnapshot([
    {
      index: 0,
      type: 'Button',
      identifier: 'save',
      rect: { x: 0, y: 100, width: 80, height: 48 },
    },
    {
      index: 1,
      type: 'Button',
      identifier: 'save',
      rect: { x: 200, y: 100, width: 80, height: 48 },
    },
  ]);
  const presentationSnapshot = makeSnapshot([
    {
      ...semanticSnapshot.nodes[1]!,
      index: 0,
      rect: { x: 220, y: 120, width: 80, height: 48 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(
      semanticSnapshot,
      { selector: { id: 'save' }, allowAtomicSelectorDispatch: true },
      'ios',
      {
        interactiveBounds: true,
        presentation: {
          snapshot: presentationSnapshot,
          presentedIndexesBySourceIndex: new Map([
            [0, []],
            [1, [0]],
          ]),
        },
      },
    ),
  ).toMatchObject({
    ok: true,
    node: { index: 1 },
    rect: { x: 220, y: 120, width: 80, height: 48 },
    matches: 1,
    dispatchCandidates: 0,
  });
});

test.each([
  { mode: 'interactive', interactiveBounds: true },
  { mode: 'non-interactive', interactiveBounds: false },
])(
  'iOS $mode target resolution uses presented bounds when the semantic match has none',
  (options) => {
    const semanticSnapshot = makeSnapshot([
      {
        index: 0,
        type: 'Application',
        rect: { x: 0, y: 0, width: 393, height: 852 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'Other',
        identifier: 'email-input',
      },
    ]);
    const presentationSnapshot = makeSnapshot([
      semanticSnapshot.nodes[0]!,
      {
        index: 1,
        parentIndex: 0,
        type: 'TextField',
        rect: { x: 20, y: 100, width: 240, height: 44 },
      },
    ]);

    expect(
      resolveMaestroTargetFromSnapshot(
        semanticSnapshot,
        { selector: { id: 'email-input' } },
        'ios',
        {
          interactiveBounds: options.interactiveBounds,
          presentation: {
            snapshot: presentationSnapshot,
            presentedIndexesBySourceIndex: new Map([
              [0, [0]],
              [1, [1]],
            ]),
          },
        },
      ),
    ).toMatchObject({
      ok: true,
      node: { index: 1, identifier: 'email-input' },
      rect: { x: 20, y: 100, width: 240, height: 44 },
      matches: 1,
    });
  },
);

test('iOS target resolution takes geometry from the representative that proved visibility', () => {
  const semanticSnapshot = makeSnapshot([
    {
      index: 0,
      type: 'Application',
      rect: { x: 0, y: 0, width: 393, height: 852 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Other',
      identifier: 'email-input',
      rect: { x: 20, y: 100, width: 240, height: 44 },
    },
  ]);
  const presentationSnapshot = makeSnapshot([
    semanticSnapshot.nodes[0]!,
    {
      index: 1,
      parentIndex: 0,
      type: 'StaticText',
      rect: { x: 20, y: 900, width: 240, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'TextField',
      rect: { x: 20, y: 100, width: 240, height: 44 },
    },
  ]);

  expect(
    resolveMaestroTargetFromSnapshot(semanticSnapshot, { selector: { id: 'email-input' } }, 'ios', {
      interactiveBounds: true,
      presentation: {
        snapshot: presentationSnapshot,
        presentedIndexesBySourceIndex: new Map([
          [0, [0]],
          [1, [1, 2]],
        ]),
      },
    }),
  ).toMatchObject({
    ok: true,
    node: { index: 1, identifier: 'email-input' },
    rect: { x: 20, y: 100, width: 240, height: 44 },
    matches: 1,
  });
});
