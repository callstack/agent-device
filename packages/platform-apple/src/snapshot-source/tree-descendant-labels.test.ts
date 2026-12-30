import assert from 'node:assert/strict';
import { test } from 'vitest';
import { decodeSnapshotBridgeTree } from './tree.ts';
import type { SnapshotSourceLimits } from './types.ts';

const limits: SnapshotSourceLimits = {
  maxRequestBytes: 1024,
  maxResponseBytes: 4096,
  maxNodes: 40,
  maxTraversalDepth: 10,
  maxDurationMs: 1000,
};

const application = 'XC_kAXXCAttributeElementType';
const frame = 'XC_kAXXCAttributeFrame';
const children = 'XC_kAXXCAttributeChildren';
const label = 'XC_kAXXCAttributeLabel';
const automationType = 'XC_kAXXCAttributeAutomationType';

test('unlabelled Cell and Button inherit the first descendant label within depth 4 (#6052)', () => {
  const viewport = { X: 0, Y: 0, Width: 390, Height: 844 };
  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [frame]: viewport,
      [children]: [
        {
          [automationType]: 75,
          [frame]: { X: 16, Y: 100, Width: 358, Height: 44 },
          [children]: [
            {
              [automationType]: 9,
              [label]: 'About',
              [frame]: { X: 16, Y: 100, Width: 358, Height: 44 },
              [children]: [],
            },
          ],
        },
        {
          [automationType]: 9,
          [frame]: { X: 16, Y: 160, Width: 170, Height: 80 },
          [children]: [
            {
              [automationType]: 48,
              [label]: '  General  ',
              [frame]: { X: 24, Y: 180, Width: 100, Height: 20 },
              [children]: [],
            },
          ],
        },
        {
          [automationType]: 75,
          [frame]: { X: 16, Y: 260, Width: 358, Height: 44 },
          [children]: [
            {
              [automationType]: 0,
              [children]: [
                {
                  [automationType]: 9,
                  [children]: [{ [automationType]: 48, [label]: 'First', [children]: [] }],
                },
                {
                  [automationType]: 48,
                  [label]: 'Second',
                  [children]: [],
                },
              ],
            },
          ],
        },
      ],
    },
    { truncated: false },
    limits,
  ).nodes;

  assert.equal(result[1]?.type, 'Cell');
  assert.equal(result[1]?.label, 'About');
  assert.equal(result[2]?.type, 'Button');
  assert.equal(result[2]?.label, 'About');
  assert.equal(result[3]?.type, 'Button');
  assert.equal(result[3]?.label, 'General');
  assert.equal(result[5]?.type, 'Cell');
  assert.equal(result[5]?.label, 'First');
  assert.equal(result[6]?.type, 'Other');
  assert.equal(result[6]?.label, undefined);
  assert.equal(result[7]?.type, 'Button');
  assert.equal(result[7]?.label, 'First');
});

test('derived descendant labels preserve own labels, cap at depth 4, and skip wrappers and text entries (#6052)', () => {
  const wrap = (depth: number, leafLabel: string): Record<string, unknown> =>
    depth === 0
      ? { [automationType]: 48, [label]: leafLabel, [children]: [] }
      : { [automationType]: 0, [children]: [wrap(depth - 1, leafLabel)] };

  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
      [children]: [
        {
          [automationType]: 9,
          [label]: 'Own',
          [children]: [{ [automationType]: 48, [label]: 'Child', [children]: [] }],
        },
        {
          [automationType]: 9,
          [children]: [wrap(3, 'AtDepth4')],
        },
        {
          [automationType]: 9,
          [children]: [wrap(4, 'AtDepth5')],
        },
        {
          [automationType]: 75,
          [children]: [
            {
              [automationType]: 52,
              [children]: [
                { [automationType]: 0, [label]: 'Vertical scroll bar, 1 page', [children]: [] },
              ],
            },
          ],
        },
        {
          [automationType]: 75,
          [label]: '   ',
          [children]: [
            { [automationType]: 48, [label]: '   ', [children]: [] },
            { [automationType]: 48, [label]: 'Real', [children]: [] },
          ],
        },
      ],
    },
    { truncated: false },
    limits,
  ).nodes;

  assert.ok(result.find((node) => node.type === 'Button' && node.label === 'Own'));
  assert.ok(result.find((node) => node.type === 'Button' && node.label === 'AtDepth4'));
  assert.ok(
    result.find((node) => node.type === 'Button' && node.depth === 1 && node.label === undefined),
  );
  assert.equal(result.find((node) => node.type === 'Cell' && node.depth === 1)?.label, undefined);
  assert.equal(result.find((node) => node.type === 'TextView')?.label, undefined);
  assert.ok(result.find((node) => node.type === 'Cell' && node.label === 'Real'));
  assert.equal(result[0]?.label, undefined, 'Application root never inherits a label');
});
