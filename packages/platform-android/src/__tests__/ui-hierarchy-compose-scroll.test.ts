import { expect, test } from 'vitest';
import { buildUiHierarchySnapshot, parseUiHierarchyTree } from '../ui-hierarchy.ts';

const VERTICAL = 'scroll-axis="vertical"';
const HORIZONTAL = 'scroll-axis="horizontal"';

type ListOptions = { tappableRows?: boolean; rowWidth?: number; host?: string };

function composeListXml(
  axis: string,
  {
    tappableRows = true,
    rowWidth = 400,
    host = 'androidx.compose.ui.platform.ComposeView',
  }: ListOptions,
) {
  const row = (index: number, top: number) => `
    <node class="android.view.View" bounds="[0,${top}][${rowWidth},${top + 400}]"
      clickable="${tappableRows}" enabled="true" visible-to-user="true">
      <node class="android.widget.TextView" text="Row ${index}" enabled="true"
        bounds="[0,${top}][${rowWidth},${top + 400}]" visible-to-user="true" />
    </node>`;
  return `<hierarchy>
    <node class="${host}" bounds="[0,0][400,800]" enabled="true" visible-to-user="true">
      <node class="android.view.View" bounds="[0,0][400,800]" enabled="true" visible-to-user="true">
        <node class="android.view.View" bounds="[0,0][400,800]" enabled="true"
          visible-to-user="true" scrollable="true" can-scroll-forward="true"
          can-scroll-backward="true" ${axis}>
          ${row(0, 0)}${row(1, 400)}
        </node>
      </node>
    </node>
  </hierarchy>`;
}

type CaptureOptions = { raw?: boolean; interactiveOnly?: boolean; keepVerticalScrollers?: true };

const FOR_SCROLL: CaptureOptions = { keepVerticalScrollers: true };

function snapshotNodes(axis: string, options: CaptureOptions, list: ListOptions = {}) {
  const tree = parseUiHierarchyTree(composeListXml(axis, list));
  return buildUiHierarchySnapshot(tree, undefined, options).nodes;
}

function listFacts(nodes: ReturnType<typeof snapshotNodes>) {
  return nodes
    .filter((node) => node.hiddenContentAbove || node.hiddenContentBelow)
    .map(({ type, hiddenContentAbove, hiddenContentBelow }) => ({
      type,
      hiddenContentAbove,
      hiddenContentBelow,
    }));
}

test.each([
  { name: 'rows that can be tapped', list: {} },
  { name: 'rows that cannot be tapped', list: { tappableRows: false } },
  { name: 'rows wider than the list', list: { rowWidth: 526 } },
])('a scroll capture keeps a vertical Compose list with $name', ({ list }) => {
  expect(listFacts(snapshotNodes(VERTICAL, FOR_SCROLL, list))).toEqual([
    { type: 'android.view.View', hiddenContentAbove: true, hiddenContentBelow: true },
  ]);
});

test.each([
  { name: 'a horizontal list', axis: HORIZONTAL, list: {} },
  { name: 'a scrolling view without one scroll axis', axis: '', list: {} },
  {
    name: 'a scrolling part of a web page',
    axis: VERTICAL,
    list: { host: 'android.webkit.WebView' },
  },
])('a scroll capture claims nothing for $name', ({ axis, list }) => {
  expect(snapshotNodes(axis, FOR_SCROLL, list)).toEqual(snapshotNodes(axis, {}, list));
});

test.each([{}, { interactiveOnly: true }, { raw: true }])(
  'the scroll axis changes no other capture (%o)',
  (options) => {
    expect(snapshotNodes(VERTICAL, options)).toEqual(snapshotNodes('', options));
  },
);
