import { expect, test } from 'vitest';
import { buildUiHierarchySnapshot } from '../ui-hierarchy.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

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
  const tree = parseUiHierarchyXml(composeListXml(axis, list));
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
])('a scroll capture reads a vertical Compose list with $name as a scroll view', ({ list }) => {
  expect(listFacts(snapshotNodes(VERTICAL, FOR_SCROLL, list))).toEqual([
    { type: 'android.widget.ScrollView', hiddenContentAbove: true, hiddenContentBelow: true },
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

const LIST = 'android.view.View';
const NATIVE = 'android.widget.ScrollView';
const SIDEWAYS = 'android.widget.HorizontalScrollView';

function scroller(id: string, type: string, bottom: number, axis: string, inner = '') {
  return `<node class="${type}" resource-id="${id}" bounds="[0,0][400,${bottom}]" enabled="true"
    visible-to-user="true" scrollable="true" can-scroll-forward="true" ${axis}>
    <node class="android.widget.TextView" text="${id} row" bounds="[0,0][400,40]" enabled="true"
      clickable="true" visible-to-user="true" />${inner}</node>`;
}

const WIDE_ROW = `<node class="android.widget.TextView" text="Wide" bounds="[0,0][460,40]"
  enabled="true" clickable="true" visible-to-user="true" />`;

test.each([
  {
    name: 'only the outer of two nested lists',
    screen: scroller('outer', LIST, 800, VERTICAL, scroller('inner', LIST, 300, VERTICAL)),
    scrollViews: ['outer'],
  },
  {
    name: 'only the largest of separate lists',
    screen:
      scroller('small', LIST, 200, VERTICAL) +
      scroller('large', LIST, 600, VERTICAL) +
      scroller('medium', LIST, 400, VERTICAL),
    scrollViews: ['large'],
  },
  {
    name: 'the list on a page of a pager',
    screen: scroller('pager', LIST, 800, '', scroller('page', LIST, 800, VERTICAL)),
    scrollViews: ['page'],
  },
  {
    name: 'the native page that fills a list',
    screen: scroller('feed', LIST, 800, VERTICAL, scroller('page', NATIVE, 800, VERTICAL)),
    scrollViews: ['page'],
  },
  {
    name: 'the list that fills another list',
    screen: scroller('feed', LIST, 800, VERTICAL, scroller('page', LIST, 800, VERTICAL)),
    scrollViews: ['page'],
  },
  {
    name: 'a list and the native box inside it',
    screen: scroller('list', LIST, 800, VERTICAL, scroller('box', NATIVE, 200, '')),
    scrollViews: ['list', 'box'],
  },
  {
    name: 'no list inside a native scroll view',
    screen: scroller('form', NATIVE, 800, '', scroller('list', LIST, 300, VERTICAL)),
    scrollViews: ['form'],
  },
  {
    name: 'no list beside a native scroll view',
    screen: scroller('list', LIST, 600, VERTICAL) + scroller('form', NATIVE, 200, ''),
    scrollViews: ['form'],
  },
  {
    name: 'no list beside a native scroll view with a row wider than itself',
    screen:
      scroller('list', LIST, 600, VERTICAL) + scroller('form', NATIVE, 200, VERTICAL, WIDE_ROW),
    scrollViews: ['form'],
  },
  {
    name: 'the list under a sideways scroll view',
    screen: scroller('chips', SIDEWAYS, 200, HORIZONTAL) + scroller('list', LIST, 600, VERTICAL),
    scrollViews: ['list'],
  },
])('a scroll capture publishes $name', ({ screen, scrollViews }) => {
  const tree = parseUiHierarchyXml(`<hierarchy>
    <node class="androidx.compose.ui.platform.ComposeView" bounds="[0,0][400,800]" enabled="true"
      visible-to-user="true">${screen}</node>
  </hierarchy>`);
  const { nodes } = buildUiHierarchySnapshot(tree, undefined, FOR_SCROLL);
  expect(nodes.filter((node) => node.type === NATIVE).map((node) => node.identifier)).toEqual(
    scrollViews,
  );
});
