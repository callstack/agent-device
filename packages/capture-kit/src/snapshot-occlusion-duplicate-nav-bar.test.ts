import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { annotateCoveredSnapshotNodes } from './snapshot-occlusion.ts';

test('captured scrolled FamilyActivityPicker (-i): empty duplicate remote NavigationBar does not cover Cancel or Done', () => {
  // Captured on iPhone XS (iOS 18.7.11) after expanding Utilities and scrolling inside
  // Apple's unwrapped `.familyActivityPicker(isPresented:)` without focusing Search.
  // The interactive projection deduplicates the repeated bar items, leaving a childless
  // second NavigationBar "Cancel" at (0, 54, 375x56) inside the first bar (0, 54, 375x108).
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Application',
      label: 'Gestalt',
      rect: { x: 0, y: 0, width: 375, height: 812 },
    },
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
      identifier: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 3,
      parentIndex: 2,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 4,
      parentIndex: 2,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 118.33, y: 71.67, width: 138.33, height: 20.33 },
    },
    {
      index: 5,
      parentIndex: 2,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 6,
      parentIndex: 2,
      type: 'SearchField',
      label: 'Search',
      hittable: true,
      rect: { x: 16, y: 111, width: 343, height: 36 },
    },
    {
      index: 83,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Cancel',
      identifier: 'Choose Activities',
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

test('captured scrolled FamilyActivityPicker (--raw): duplicate NavigationBar repeating the same controls at identical rects does not cover the first bar', () => {
  // Exact raw navigation-bar subtrees from the same iOS 18.7.11 scrolled FamilyActivityPicker
  // capture (indices 22..33 and 215..222): the second bar repeats Cancel, Choose Activities, and
  // Done at identical rects inside wrapper Other nodes.
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Application',
      label: 'Gestalt',
      rect: { x: 0, y: 0, width: 375, height: 812 },
    },
    { index: 18, parentIndex: 0, type: 'Other', rect: { x: 0, y: 54, width: 375, height: 758 } },
    {
      index: 21,
      parentIndex: 18,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 0, y: 54, width: 375, height: 758 },
    },
    {
      index: 22,
      parentIndex: 21,
      type: 'NavigationBar',
      label: 'Cancel',
      identifier: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 23,
      parentIndex: 22,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 25,
      parentIndex: 23,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 26,
      parentIndex: 22,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 118.33, y: 71.67, width: 138.33, height: 20.33 },
    },
    {
      index: 27,
      parentIndex: 22,
      type: 'Other',
      label: 'Done',
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 29,
      parentIndex: 27,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 30,
      parentIndex: 22,
      type: 'SearchField',
      label: 'Search',
      hittable: true,
      rect: { x: 16, y: 111, width: 343, height: 36 },
    },
    {
      index: 214,
      parentIndex: 18,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 0, y: 54, width: 375, height: 758 },
    },
    {
      index: 215,
      parentIndex: 214,
      type: 'NavigationBar',
      label: 'Cancel',
      identifier: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 56 },
    },
    {
      index: 216,
      parentIndex: 215,
      type: 'Other',
      label: 'Cancel',
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 218,
      parentIndex: 216,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 219,
      parentIndex: 215,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 118.33, y: 71.67, width: 138.33, height: 20.33 },
    },
    {
      index: 220,
      parentIndex: 215,
      type: 'Other',
      label: 'Done',
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 222,
      parentIndex: 220,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);
  const byIndex = new Map(annotated.map((node) => [node.index, node]));

  assert.equal(byIndex.get(22)?.interactionBlocked, undefined);
  assert.equal(byIndex.get(25)?.interactionBlocked, undefined);
  assert.equal(byIndex.get(26)?.interactionBlocked, undefined);
  assert.equal(byIndex.get(29)?.interactionBlocked, undefined);
});

test('captured active Search bar in FamilyActivityPicker still covers Cancel and Done', () => {
  // Captured on iPhone XS (iOS 18.7.11) when Search is focused inside unwrapped
  // FamilyActivityPicker: the active UISearchController bar at (0, 54, 375x52) draws a focused
  // SearchField at (16, 62) and a search-dismiss Cancel button at (306, 64) directly over Done.
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Application',
      label: 'Gestalt',
      rect: { x: 0, y: 0, width: 375, height: 812 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Cancel',
      identifier: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 16, y: 68, width: 60.67, height: 28.33 },
    },
    {
      index: 3,
      parentIndex: 1,
      type: 'StaticText',
      label: 'Choose Activities',
      hittable: true,
      rect: { x: 118.33, y: 71.67, width: 138.33, height: 20.33 },
    },
    {
      index: 4,
      parentIndex: 1,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 5,
      parentIndex: 1,
      type: 'SearchField',
      label: 'Search',
      hittable: true,
      rect: { x: 16, y: 111, width: 343, height: 36 },
    },
    {
      index: 17,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Cancel',
      identifier: 'Choose Activities',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 52 },
    },
    {
      index: 18,
      parentIndex: 17,
      type: 'SearchField',
      label: 'Search',
      hittable: true,
      rect: { x: 16, y: 62, width: 279, height: 36 },
    },
    {
      index: 21,
      parentIndex: 17,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 306, y: 64, width: 53, height: 30 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);
  const byIndex = new Map(annotated.map((node) => [node.index, node]));

  assert.equal(byIndex.get(2)?.interactionBlocked, 'covered');
  assert.equal(byIndex.get(3)?.interactionBlocked, 'covered');
  assert.equal(byIndex.get(4)?.interactionBlocked, 'covered');
});

test('a full-screen cover with the same title still covers the lower navigation bar and Edit button', () => {
  // Captured full-screen cover geometry (bar height 108 over 106) with identical title "Home":
  // must stay covered even when the cover bar has no buttons, has a Link, has an unlabeled icon
  // button, has a button reusing a label at another position, or draws its own StaticText.
  const baseNodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Other',
      role: 'SwiftUIApplication',
      label: 'SheetRepro',
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'NavigationBar',
      role: 'SwiftUI.UIKitNavigationBar',
      label: 'Home',
      hittable: true,
      rect: { x: 0, y: 62, width: 402, height: 106 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      role: 'SwiftUI.AccessibilityNode',
      label: 'Edit',
      hittable: true,
      rect: { x: 328.67, y: 66, width: 53.33, height: 36 },
    },
    {
      index: 3,
      parentIndex: 1,
      type: 'Button',
      role: 'SwiftUI.AccessibilityNode',
      label: '',
      hittable: true,
      rect: { x: 270, y: 66, width: 36, height: 36 },
    },
  ];

  const coverCases: Array<{
    name: string;
    coverHeight: number;
    coverParentIndex: number;
    extraNodes: RawSnapshotNode[];
  }> = [
    {
      name: 'captured taller cover with no buttons',
      coverHeight: 108,
      coverParentIndex: 0,
      extraNodes: [],
    },
    {
      name: 'same-height cover with a Link control',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'Link',
          label: 'Help',
          hittable: true,
          rect: { x: 20, y: 66, width: 60, height: 36 },
        },
      ],
    },
    {
      name: 'same-height cover with an unlabeled icon button at a different position',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'Button',
          label: '',
          hittable: true,
          rect: { x: 20, y: 66, width: 36, height: 36 },
        },
      ],
    },
    {
      name: 'same-height cover reusing a button label at a different position',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'Button',
          label: 'Edit',
          hittable: true,
          rect: { x: 20, y: 66, width: 53.33, height: 36 },
        },
      ],
    },
    {
      name: 'same-height cover drawing its own StaticText',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'StaticText',
          label: 'Home',
          hittable: true,
          rect: { x: 160, y: 72, width: 80, height: 22 },
        },
      ],
    },
    {
      name: 'same-height cover with a hittable identifier-only Other control',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'Other',
          identifier: 'close-btn',
          hittable: true,
          rect: { x: 20, y: 66, width: 36, height: 36 },
        },
      ],
    },
    {
      name: 'same-height cover with a labelled Other container wrapping a hittable child',
      coverHeight: 106,
      coverParentIndex: 10,
      extraNodes: [
        {
          index: 20,
          parentIndex: 19,
          type: 'Other',
          label: 'Close',
          rect: { x: 20, y: 66, width: 52, height: 36 },
        },
        {
          index: 21,
          parentIndex: 20,
          type: 'Other',
          hittable: true,
          rect: { x: 20, y: 66, width: 52, height: 36 },
        },
      ],
    },
  ];

  for (const coverCase of coverCases) {
    const coverWrapper: RawSnapshotNode[] =
      coverCase.coverParentIndex === 10
        ? [
            {
              index: 10,
              parentIndex: 0,
              type: 'Other',
              rect: { x: 0, y: 0, width: 402, height: 874 },
            },
          ]
        : [];
    const annotated = annotateCoveredSnapshotNodes([
      ...baseNodes,
      ...coverWrapper,
      {
        index: 19,
        parentIndex: coverCase.coverParentIndex,
        type: 'NavigationBar',
        role: 'SwiftUI.UIKitNavigationBar',
        label: 'Home',
        hittable: true,
        rect: { x: 0, y: 62, width: 402, height: coverCase.coverHeight },
      },
      ...coverCase.extraNodes,
    ]);
    const byIndex = new Map(annotated.map((node) => [node.index, node]));
    assert.equal(byIndex.get(2)?.interactionBlocked, 'covered', coverCase.name);
  }
});

test('a duplicate remote navigation bar still covers stale list rows outside the first bar', () => {
  const nodes: RawSnapshotNode[] = [
    {
      index: 0,
      type: 'Application',
      label: 'Gestalt',
      rect: { x: 0, y: 0, width: 375, height: 812 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 108 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Done',
      hittable: true,
      rect: { x: 309.33, y: 68, width: 49.67, height: 28.33 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Switch',
      label: 'All Apps & Categories',
      hittable: true,
      rect: { x: 16, y: 68, width: 343, height: 36 },
    },
    {
      index: 4,
      parentIndex: 0,
      type: 'NavigationBar',
      label: 'Cancel',
      hittable: true,
      rect: { x: 0, y: 54, width: 375, height: 56 },
    },
  ];

  const annotated = annotateCoveredSnapshotNodes(nodes);

  assert.equal(annotated[2]?.interactionBlocked, undefined);
  assert.equal(annotated[3]?.interactionBlocked, 'covered');
});
