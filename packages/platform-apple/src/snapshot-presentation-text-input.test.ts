import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readSnapshotTextInputGeometry } from '@agent-device/contracts/capture';
import { IOS_SIMULATOR } from './__tests__/device-fixtures.ts';
import { presentAppleRunnerSnapshot, readAppleSnapshotResult } from './snapshot-presentation.ts';

const screen = { x: 0, y: 0, width: 390, height: 844 };

test('complete runner snapshot attaches text input geometry even when interactive compaction suppresses a TextView', () => {
  const field = { x: 10, y: 100, width: 300, height: 40 };
  const read = readAppleSnapshotResult(
    {
      snapshotViewport: { kind: 'reported', rect: screen },
      truncated: false,
      nodes: [
        { index: 0, depth: 0, type: 'Application', rect: screen },
        { index: 1, parentIndex: 0, depth: 1, type: 'Cell', rect: field, hittable: true },
        {
          index: 2,
          parentIndex: 1,
          depth: 2,
          type: 'TextView',
          label: 'Message',
          rect: field,
          editable: true,
          enabled: true,
          hittable: true,
        },
        {
          index: 3,
          parentIndex: 0,
          depth: 1,
          type: 'TextField',
          rect: { x: 0, y: 0, width: 0, height: 40 },
        },
      ],
    },
    IOS_SIMULATOR,
  );
  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, { interactiveOnly: true }, read);
  assert.equal(
    presented.nodes.some((node) => node.type === 'TextView'),
    false,
  );
  assert.deepEqual(readSnapshotTextInputGeometry(presented.nodes), { rects: [field] });
});

test('scoped runner snapshot reads text input geometry from an untruncated qualityPayload', () => {
  const searchRect = { x: 16, y: 120, width: 358, height: 44 };
  const home = {
    index: 1,
    parentIndex: 0,
    depth: 1,
    type: 'Button',
    label: 'Home',
    rect: { x: 16, y: 740, width: 80, height: 44 },
    hittable: true,
  };
  const read = readAppleSnapshotResult(
    {
      snapshotViewport: { kind: 'reported', rect: screen },
      truncated: false,
      nodes: [{ ...home, index: 0, parentIndex: undefined, depth: 0 }],
      qualityPayload: {
        nodes: [
          { index: 0, depth: 0, type: 'Application', rect: screen },
          home,
          {
            index: 2,
            parentIndex: 0,
            depth: 1,
            type: 'SearchField',
            label: 'Search',
            rect: searchRect,
            hittable: true,
          },
        ],
        truncated: false,
      },
    },
    IOS_SIMULATOR,
  );
  const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, { scope: 'Home' }, read);
  assert.deepEqual(readSnapshotTextInputGeometry(presented.nodes), { rects: [searchRect] });
});

test.each([
  { label: 'truncated payload', options: undefined, result: { truncated: true } },
  { label: 'unknown truncation', options: undefined, result: {} },
  {
    label: 'depth-limited without qualityPayload',
    options: { depth: 1 },
    result: { truncated: false },
  },
  {
    label: 'scoped without qualityPayload',
    options: { scope: 'Search' },
    result: { truncated: false },
  },
  {
    label: 'truncated qualityPayload',
    options: { depth: 1 },
    result: {
      truncated: false,
      qualityPayload: {
        nodes: [{ index: 0, type: 'Application', rect: screen }],
        truncated: true,
        scope: null,
      },
    },
  },
  {
    label: 'effectiveDepth cap',
    options: undefined,
    result: {
      truncated: false,
      quality: { state: 'recovered' as const, backend: 'private-ax' as const, effectiveDepth: 6 },
    },
  },
])(
  'incomplete runner snapshot omits text input geometry: $label',
  ({ options, result: overrides }) => {
    const presented = presentAppleRunnerSnapshot(IOS_SIMULATOR, options, {
      viewportEvidence: { kind: 'reported', rect: screen },
      nodes: [
        { index: 0, depth: 0, type: 'Application', rect: screen },
        {
          index: 1,
          parentIndex: 0,
          depth: 1,
          type: 'SearchField',
          label: 'Search',
          rect: { x: 16, y: 120, width: 358, height: 44 },
          hittable: true,
        },
      ],
      ...overrides,
    });
    assert.equal(readSnapshotTextInputGeometry(presented.nodes), undefined);
  },
);
