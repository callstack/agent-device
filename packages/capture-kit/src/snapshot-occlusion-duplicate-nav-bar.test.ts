import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { annotateCoveredSnapshotNodes } from './snapshot-occlusion.ts';

test('a duplicate remote navigation bar with the same label and top span does not cover its own bar controls', () => {
  // Remote views such as iOS FamilyActivityPicker can publish a duplicate NavigationBar later
  // in the accessibility tree at the same top-left origin and width (matching height or collapsed
  // after scroll). The earlier bar's Cancel / Done buttons must remain tappable.
  const nodes: RawSnapshotNode[] = [
    { index: 0, type: 'Application', label: 'Host', rect: { x: 0, y: 0, width: 375, height: 812 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 0, y: 54, width: 375, height: 758 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 3,
      parentIndex: 2,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 16, y: 68, width: 61, height: 28 },
    },
    {
      index: 4,
      parentIndex: 2,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 118, y: 72, width: 138, height: 20 },
    },
    {
      index: 5,
      parentIndex: 2,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309, y: 68, width: 50, height: 28 },
    },
    {
      index: 6,
      parentIndex: 1,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 56 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);

  assert.equal(annotated[2]?.interactionBlocked, undefined);
  assert.equal(annotated[3]?.interactionBlocked, undefined);
  assert.equal(annotated[4]?.interactionBlocked, undefined);
  assert.equal(annotated[5]?.interactionBlocked, undefined);
  assert.equal(annotated[5]?.hittable, true);
});

test('a duplicate remote navigation bar with a search field still covers stale list rows beneath it, not the earlier nav bar', () => {
  const nodes: RawSnapshotNode[] = [
    { index: 0, type: 'Application', label: 'Host', rect: { x: 0, y: 0, width: 375, height: 812 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 110, width: 375, height: 108 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 16, y: 170, width: 277, height: 41 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Switch',
      label: 'All Apps & Categories',
      hittable: true,
      rect: { x: 16, y: 218, width: 343, height: 48 },
    },
    {
      index: 4,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 110, width: 375, height: 160 },
    },
    {
      index: 5,
      parentIndex: 4,
      type: 'SearchField',
      label: 'Search',
      hittable: true,
      rect: { x: 16, y: 219, width: 343, height: 36 },
    },
    {
      index: 6,
      parentIndex: 5,
      type: 'Button',
      label: 'Dictate',
      hittable: true,
      rect: { x: 334, y: 226, width: 17, height: 22 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);

  assert.equal(annotated[1]?.interactionBlocked, undefined);
  assert.equal(annotated[2]?.interactionBlocked, undefined);
  assert.equal(annotated[3]?.interactionBlocked, 'covered');
});

test('a stacked navigation bar with the same title still covers the lower bar when it introduces distinct buttons', () => {
  const nodes: RawSnapshotNode[] = [
    { index: 0, type: 'Application', label: 'Host', rect: { x: 0, y: 0, width: 375, height: 812 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Details',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 106 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Edit',
      hittable: true,
      rect: { x: 309, y: 68, width: 50, height: 28 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Details',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 4,
      parentIndex: 3,
      type: 'Button',
      label: 'Close',
      hittable: true,
      rect: { x: 16, y: 68, width: 61, height: 28 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);

  assert.equal(annotated[1]?.interactionBlocked, 'covered');
  assert.equal(annotated[2]?.interactionBlocked, 'covered');
});

test('a duplicate remote navigation bar under a different ancestor with matching rect does not cover the earlier bar buttons', () => {
  const nodes: RawSnapshotNode[] = [
    { index: 0, type: 'Application', label: 'Host', rect: { x: 0, y: 0, width: 375, height: 812 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 0, y: 54, width: 375, height: 758 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Other',
      label: 'Remote',
      rect: { x: 0, y: 54, width: 375, height: 758 },
    },
    {
      index: 3,
      parentIndex: 2,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 56 },
    },
    {
      index: 4,
      parentIndex: 3,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309, y: 68, width: 50, height: 28 },
    },
    {
      index: 5,
      parentIndex: 1,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 56 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);

  assert.equal(annotated[3]?.interactionBlocked, undefined);
  assert.equal(annotated[4]?.interactionBlocked, undefined);
});
