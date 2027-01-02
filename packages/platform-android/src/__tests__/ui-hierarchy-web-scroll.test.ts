import { expect, test } from 'vitest';
import { buildUiHierarchySnapshot } from '../ui-hierarchy.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

const WEB_VIEW = 'android.webkit.WebView';
const WEB_PART = 'android.view.View';
const COMPOSE = 'android.view.View';
const NATIVE = 'android.widget.ScrollView';

const UP = 'can-scroll-up="true" can-scroll-backward="true"';
const DOWN = 'can-scroll-down="true" can-scroll-forward="true"';
const RIGHT = 'can-scroll-forward="true"';

function node(id: string, type: string, actions: string, inner = '', bottom = 800) {
  const scrollable = actions ? 'scrollable="true"' : '';
  return `<node class="${type}" resource-id="${id}" bounds="[0,0][400,${bottom}]" enabled="true"
    visible-to-user="true" ${scrollable} ${actions}>
    <node class="android.widget.TextView" text="${id} text" bounds="[0,0][400,40]" enabled="true"
      visible-to-user="true" />${inner}</node>`;
}

function snapshotNodes(screen: string, options: { keepVerticalScrollers?: true }) {
  const tree = parseUiHierarchyXml(`<hierarchy>
    <node class="android.widget.FrameLayout" bounds="[0,0][400,800]" enabled="true"
      visible-to-user="true">${screen}</node>
  </hierarchy>`);
  return buildUiHierarchySnapshot(tree, undefined, options).nodes;
}

function scrollViews(screen: string) {
  return snapshotNodes(screen, { keepVerticalScrollers: true })
    .filter((candidate) => candidate.type === NATIVE)
    .map(({ identifier, hiddenContentAbove, hiddenContentBelow }) => ({
      id: identifier,
      above: hiddenContentAbove === true,
      below: hiddenContentBelow === true,
    }));
}

test.each([
  { name: 'at its top', actions: DOWN, above: false, below: true },
  { name: 'in the middle', actions: `${UP} ${DOWN}`, above: true, below: true },
  { name: 'at its bottom', actions: UP, above: true, below: false },
  {
    // The forward action stays while the page can still move sideways.
    name: 'at its bottom but not at its right edge',
    actions: `can-scroll-up="true" can-scroll-backward="true" ${RIGHT}`,
    above: true,
    below: false,
  },
])('a scroll capture reads a web page $name', ({ actions, above, below }) => {
  expect(scrollViews(node('page', WEB_VIEW, actions))).toEqual([{ id: 'page', above, below }]);
});

test.each([
  { name: 'nothing for a page that only moves sideways', screen: node('page', WEB_VIEW, RIGHT) },
  {
    name: 'nothing for a helper that does not name the direction',
    screen: node('page', WEB_VIEW, 'can-scroll-forward="true" can-scroll-backward="true"'),
  },
])('a scroll capture claims $name', ({ screen }) => {
  expect(scrollViews(screen)).toEqual([]);
});

test('a scrolling web list at its bottom has nothing below while it can move sideways', () => {
  const list = node('list', 'android.widget.ListView', `${UP} ${RIGHT}`);
  expect(scrollViews(node('page', WEB_VIEW, '', list))).toEqual([
    { id: 'list', above: true, below: false },
  ]);
});

test.each([
  {
    name: 'the scrolling part of a page that is fixed itself',
    screen: node('page', WEB_VIEW, '', node('feed', WEB_PART, DOWN)),
    ids: ['feed'],
  },
  {
    name: 'the page, not a scrolling box in it',
    screen: node('page', WEB_VIEW, DOWN, node('box', WEB_PART, DOWN, '', 200)),
    ids: ['page'],
  },
  {
    name: 'the native scroll view around a web view',
    screen: node('form', NATIVE, DOWN, node('page', WEB_VIEW, DOWN, '', 300)),
    ids: ['form'],
  },
  {
    // At the top of the web page, the list around it can still have content above.
    name: 'the Compose list around a web page that fills it',
    screen: node('list', COMPOSE, `scroll-axis="vertical" ${UP}`, node('page', WEB_VIEW, DOWN)),
    ids: ['list'],
  },
  {
    name: 'the Compose list beside a larger web page',
    screen:
      node('list', COMPOSE, `scroll-axis="vertical" ${UP}`, '', 200) + node('page', WEB_VIEW, DOWN),
    ids: ['list'],
  },
])('a scroll capture publishes $name', ({ screen, ids }) => {
  expect(scrollViews(screen).map(({ id }) => id)).toEqual(ids);
});

test.each([WEB_PART, 'android.widget.ListView'])(
  'a scroll capture looks through a hidden web %s to the visible part in it',
  (panelType) => {
    const panel = node('panel', panelType, DOWN, node('feed', WEB_PART, DOWN, '', 400)).replace(
      'visible-to-user="true"',
      'visible-to-user="false"',
    );
    expect(scrollViews(node('page', WEB_VIEW, '', panel))).toEqual([
      { id: 'feed', above: false, below: true },
    ]);
  },
);

test.each([
  { name: 'only the part that fills it', page: UP, part: DOWN },
  { name: 'only the page', page: DOWN, part: UP },
])('a page and a part that fills it have content both ways when $name can move down', (screen) => {
  const part = node('part', WEB_PART, screen.part);
  expect(scrollViews(node('page', WEB_VIEW, screen.page, part))).toEqual([
    { id: 'page', above: true, below: true },
  ]);
});

const HIDDEN_LIST = node('hidden', 'android.widget.ListView', DOWN).replace(
  'visible-to-user="true"',
  'visible-to-user="false"',
);
const SIDEWAYS_LIST = node('sideways', 'android.widget.ListView', RIGHT, '', 200);

test.each([
  { name: 'a hidden list', list: HIDDEN_LIST },
  { name: 'a list that only moves sideways', list: SIDEWAYS_LIST },
])('a scroll capture finds the scrolling part of a fixed page beside $name', ({ list }) => {
  const feed = node('feed', WEB_PART, `${UP} ${DOWN}`);
  const found = [{ id: 'feed', above: true, below: true }];
  expect(scrollViews(node('page', WEB_VIEW, '', list + feed))).toEqual(found);
  expect(scrollViews(node('page', WEB_VIEW, '', feed + list))).toEqual(found);
});

test('a part that fills the page above the navigation bar counts as filling the page', () => {
  const bar = `<node class="android.widget.FrameLayout" package="com.android.systemui"
    resource-id="com.android.systemui:id/navigation_bar_frame" bounds="[0,760][400,800]"
    window-bounds="[0,760][400,800]" window-index="0" window-type="3" window-layer="10"
    visible-to-user="true" />`;
  const part = node('part', WEB_PART, DOWN, '', 760);
  const app = `<node class="android.widget.FrameLayout" package="dev.web" bounds="[0,0][400,800]"
    window-bounds="[0,0][400,800]" window-index="1" window-type="1" window-layer="1"
    visible-to-user="true">${node('page', WEB_VIEW, UP, part)}</node>`;
  const { nodes } = buildUiHierarchySnapshot(
    parseUiHierarchyXml(`<hierarchy>${bar}${app}</hierarchy>`),
    undefined,
    { keepVerticalScrollers: true },
  );
  expect(nodes.find(({ identifier }) => identifier === 'page')).toMatchObject({
    rect: { x: 0, y: 0, width: 400, height: 760 },
    hiddenContentAbove: true,
    hiddenContentBelow: true,
  });
});

test('a hidden web list keeps its effect when the helper does not name the direction', () => {
  const list = node('list', COMPOSE, `scroll-axis="vertical" ${UP}`, '', 200);
  const panel = node('panel', 'android.widget.ListView', RIGHT).replace(
    'visible-to-user="true"',
    'visible-to-user="false"',
  );
  expect(scrollViews(list + node('page', WEB_VIEW, '', panel))).toEqual([]);
});

test('a scroll capture ignores a hidden part that fills the page', () => {
  const part = node('part', WEB_PART, DOWN).replace(
    'visible-to-user="true"',
    'visible-to-user="false"',
  );
  expect(scrollViews(node('page', WEB_VIEW, UP, part))).toEqual([
    { id: 'page', above: true, below: false },
  ]);
});

test('the scroll direction of a web page changes no other capture', () => {
  const described = snapshotNodes(node('page', WEB_VIEW, `${UP} ${DOWN}`), {});
  const plain = snapshotNodes(
    node('page', WEB_VIEW, 'can-scroll-forward="true" can-scroll-backward="true"'),
    {},
  );
  expect(described).toEqual(plain);
  expect(described.map(({ type }) => type)).not.toContain(NATIVE);
});
