import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { parseVegaPageSource, snapshotVega } from '../snapshot.ts';
import type { SnapshotOptions } from '@agent-device/contracts/interactor-types';
import { withVegaToolProvider } from '../tool-provider.ts';
import {
  createVegaToolProviderStub,
  type VegaAdapterStub,
  isAgentDeviceError,
} from '../command-host.fixtures.ts';

const PAGE_SOURCE = `<?xml version="1.0"?>
<root id="1"><app id="1" appName="com.example.app"><traits><publisherRoot toolkitName="UIToolkit"/></traits>
<window x="0" y="0" width="1920" height="1080" id="2" index="0" alpha="100" zOrder="0"><traits><window id="3" index="0"/></traits>
<child x="0" y="0" width="1920" height="1080" id="3" test_id="screen"><traits><visibility alpha="100"/></traits>
<child x="0" y="0" width="0" height="0" id="4" test_id="hidden"/>
<child x="10" y="20" width="300" height="80" id="5" clickable="true" focusable="true" focused="true" description="Play" test_id="play-button" role="button"><traits><focusable focused="true"/></traits></child>
<child x="10" y="120" width="300" height="40" id="6" test_id="title"><text>Enter</text></child>
<child x="10" y="200" width="300" height="40" id="7" editable="true" focusable="true" role="edit"><text>abc</text><traits><editable inputType="text"/></traits></child>
<child x="10" y="300" width="300" height="40" id="8" editable="true" focusable="true" role="edit"><text>secret</text><traits><editable inputType="password"/></traits></child>
</child></window></app></root>`;

const VVD = { id: 'VirtualDevice' };

function runnerReplying(stdout: string): VegaAdapterStub {
  return {
    isAvailable: async () => true,
    run: async () => {
      throw new Error('the page source is read on the device shell, not the Vega CLI');
    },
    runOnDevice: async () => ({ stdout, stderr: '', exitCode: 0 }),
  };
}

async function snapshotOf(stdout: string, options?: SnapshotOptions) {
  return await withVegaToolProvider(
    createVegaToolProviderStub(runnerReplying(stdout)),
    async () => await snapshotVega(VVD, options),
  );
}

const reply = (result: string) => JSON.stringify({ id: 1, jsonrpc: '2.0', result });

test('the page source becomes a flat tree with ids, labels, focus and parents', async () => {
  const { nodes, truncated } = await snapshotOf(reply(PAGE_SOURCE));

  assert.equal(truncated, undefined);
  assert.deepEqual(
    nodes.map(({ parentIndex, identifier, label, focused, hittable }) => [
      parentIndex,
      identifier,
      label,
      focused,
      hittable,
    ]),
    [
      [undefined, undefined, undefined, false, false],
      [0, 'screen', undefined, false, false],
      [1, 'hidden', undefined, false, false],
      [1, 'play-button', 'Play', true, true],
      [1, 'title', 'Enter', false, false],
      [1, undefined, undefined, false, true],
      [1, undefined, undefined, false, true],
    ],
  );
  assert.deepEqual(nodes[3]?.rect, { x: 10, y: 20, width: 300, height: 80 });
  assert.equal(nodes[2]?.visibleToUser, false);
  assert.equal(nodes[5]?.value, 'abc');
  assert.equal(nodes[5]?.editable, true);
  assert.equal(nodes[6]?.password, true);
  assert.equal(nodes[6]?.value, undefined);
});

test('interactiveOnly keeps controls and reparents nothing under dropped nodes', async () => {
  const { nodes } = await snapshotOf(reply(PAGE_SOURCE), {
    interactiveOnly: true,
  });

  assert.deepEqual(
    nodes.map((node) => [node.identifier, node.parentIndex]),
    [
      ['play-button', undefined],
      [undefined, undefined],
      [undefined, undefined],
    ],
  );
});

test('depth bounds the walk', async () => {
  const { nodes } = await snapshotOf(reply(PAGE_SOURCE), { depth: 1 });

  assert.deepEqual(
    nodes.map((node) => node.identifier),
    [undefined, 'screen'],
  );
});

test.each([
  ['an empty answer', '', /answered nothing/],
  ['a toolkit error', JSON.stringify({ error: { message: 'boom' } }), /refused getPageSource/],
])('%s is surfaced, not parsed as a tree', async (_name, stdout, message) => {
  await assert.rejects(snapshotOf(stdout), message);
});

test('an empty document is refused', () => {
  assert.throws(() => parseVegaPageSource(''), /empty/);
});

const STATE_PAGE_SOURCE = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="0" y="0" width="300" height="40" test_id="disabled" role="button"><traits><enableable enabled="false"/></traits></child>
<child x="0" y="50" width="300" height="40" test_id="checked" role="checkbox"><traits><checkable checked="true" mixed="false"/></traits></child>
<child x="0" y="100" width="300" height="40" test_id="unchecked" role="checkbox"><traits><checkable checked="false" mixed="false"/></traits></child>
<child x="0" y="150" width="300" height="40" test_id="mixed" role="checkbox"><traits><checkable checked="false" mixed="true"/></traits></child>
<child x="0" y="200" width="300" height="40" test_id="switch" role="switch"><traits><enableable enabled="true"/><switchable on="true"/></traits></child>
<child x="0" y="250" width="300" height="40" test_id="tab" role="tab"><traits><selectable selected="true"/></traits></child>
<child x="0" y="300" width="300" height="40" test_id="other-tab" role="tab"><traits><selectable selected="false"/></traits></child>
</window></app></root>`;

test('traits report disabled, checked and selected, and stay absent on a node without them', async () => {
  const { nodes } = await snapshotOf(reply(STATE_PAGE_SOURCE));

  assert.deepEqual(
    nodes.slice(1).map((node) => [node.identifier, node.enabled, node.checked, node.selected]),
    [
      ['disabled', false, undefined, undefined],
      ['checked', true, true, undefined],
      ['unchecked', true, false, undefined],
      ['mixed', true, 'mixed', undefined],
      ['switch', true, true, undefined],
      ['tab', true, undefined, true],
      ['other-tab', true, undefined, false],
    ],
  );
});

const fieldShowing = (text: string, editable: string) =>
  `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="10" y="200" width="300" height="40" editable="true" focusable="true" role="edit"><text>${text}</text><traits><editable ${editable}/></traits></child>
</window></app></root>`;

test('a shown placeholder is the placeholder of an empty field, not its value', async () => {
  const { nodes } = await snapshotOf(
    reply(fieldShowing('Your name', 'showingHintText="true" selectionEnd="0"')),
  );

  const field = nodes.find((node) => node.editable);
  assert.equal(field?.value, '');
  assert.equal(field?.placeholder, 'Your name');
  assert.equal(field?.hintShowing, true);
  assert.equal(field?.label, 'Your name', 'selectors find the field by the text it shows');
});

test('typed text stays the value while Vega OS keeps showingHintText set', async () => {
  const { nodes } = await snapshotOf(
    reply(fieldShowing('Ada', 'showingHintText="true" selectionEnd="3"')),
  );

  const field = nodes.find((node) => node.editable);
  assert.equal(field?.value, 'Ada');
  assert.equal(field?.placeholder, undefined);
  assert.equal(field?.hintShowing, undefined);
});

test('a password field reports no text even when it looks like a placeholder', async () => {
  const { nodes } = await snapshotOf(
    reply(fieldShowing('secret', 'hidden="true" showingHintText="true" selectionEnd="0"')),
  );

  const field = nodes.find((node) => node.editable);
  assert.equal(field?.password, true);
  assert.equal(field?.value, undefined);
  assert.equal(field?.placeholder, undefined);
  assert.equal(field?.label, undefined);
});

const FIELD_PAGE_SOURCE = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="0" y="180" width="320" height="80" id="70" description="Name" test_id="name-field">
<child x="10" y="200" width="300" height="40" id="7" editable="true" focusable="true" role="edit"><text>abc</text></child>
</child></window></app></root>`;

test('a field wrapper hands its test id and label to the editable it wraps', async () => {
  const { nodes } = await snapshotOf(reply(FIELD_PAGE_SOURCE));

  const wrapper = nodes.find((node) => node.depth === 1);
  const field = nodes.find((node) => node.editable);
  assert.equal(field?.identifier, 'name-field');
  assert.equal(field?.label, 'Name');
  assert.equal(wrapper?.identifier, undefined);
  assert.equal(wrapper?.label, undefined);
});

const UNORDERED_ROW_PAGE_SOURCE = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="400" y="100" width="600" height="80" id="10" test_id="row">
<child x="400" y="100" width="150" height="80" id="11" test_id="row-second"/>
<child x="600" y="100" width="150" height="80" id="12" test_id="row-third"/>
<child x="800" y="100" width="200" height="80" id="13" test_id="row-fourth"/>
</child>
<child x="200" y="100" width="150" height="80" id="14" test_id="row-first"/>
<child id="15" test_id="unplaced"/>
</window></app></root>`;

test('siblings come out left to right on a row, whatever order the toolkit lists them in, and an unplaced one keeps its place', async () => {
  const { nodes } = await snapshotOf(reply(UNORDERED_ROW_PAGE_SOURCE));

  assert.deepEqual(
    nodes.flatMap((node) => (node.identifier ? [node.identifier] : [])),
    ['row-first', 'row', 'row-second', 'row-third', 'row-fourth', 'unplaced'],
  );
});

/**
 * A full-height rail beside a two-by-two grid: reading order is the rail then the grid row by row. Chaining every
 * sibling that starts above the rail's bottom into one row instead leaves x to decide, which reads column by
 * column.
 */
const RAIL_BESIDE_GRID_PAGE_SOURCE = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="0" y="0" width="200" height="1080" id="30" test_id="rail"/>
<child x="400" y="100" width="200" height="80" id="31" test_id="tile-a"/>
<child x="700" y="100" width="200" height="80" id="32" test_id="tile-b"/>
<child x="400" y="300" width="200" height="80" id="33" test_id="tile-c"/>
<child x="700" y="300" width="200" height="80" id="34" test_id="tile-d"/>
</window></app></root>`;

test('a full-height sibling shares a row only with the siblings beside it, not with every sibling below', async () => {
  const { nodes } = await snapshotOf(reply(RAIL_BESIDE_GRID_PAGE_SOURCE));

  assert.deepEqual(
    nodes.flatMap((node) => (node.identifier ? [node.identifier] : [])),
    ['rail', 'tile-a', 'tile-b', 'tile-c', 'tile-d'],
  );
});

const LABEL_BESIDE_ITEMS_PAGE_SOURCE = `<root><app appName="com.example.app"><window x="0" y="0" width="1920" height="1080">
<child x="0" y="300" width="1920" height="400" id="20" test_id="items">
<child x="400" y="320" width="200" height="340" id="21" test_id="item-b"/>
<child x="100" y="320" width="200" height="300" id="22" test_id="item-a"/>
<child x="100" y="580" width="200" height="40" id="23" test_id="item-a-label"/>
</child>
<child x="0" y="800" width="1920" height="80" id="24" test_id="footer"/>
</window></app></root>`;

test('siblings whose heights overlap share a row, so a label under its item sorts beside the items', async () => {
  const { nodes } = await snapshotOf(reply(LABEL_BESIDE_ITEMS_PAGE_SOURCE));

  assert.deepEqual(
    nodes.flatMap((node) => (node.identifier ? [node.identifier] : [])),
    ['items', 'item-a', 'item-a-label', 'item-b', 'footer'],
  );
});

/** The toolkit's answer for an app that is on screen but has not published a window yet. */
const WINDOWLESS_APP = `<root><app appName="com.example.app"><traits><publisherRoot toolkitName="UIToolkit"/></traits></app></root>`;
const WITH_WINDOW = reply(PAGE_SOURCE);

/** Advances the fake clock through every retry the capture schedules. */
async function capture<T>(running: Promise<T>): Promise<T> {
  running.catch(() => undefined);
  await vi.runAllTimersAsync();
  return await running;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A device whose page source is `answers` in order, the last one repeating. */
function answeringInOrder(answers: readonly string[]) {
  let read = 0;
  return {
    isAvailable: async () => true,
    run: async () => {
      throw new Error('the page source is read on the device shell, not the Vega CLI');
    },
    runOnDevice: async () => ({
      stdout: answers[Math.min(read++, answers.length - 1)]!,
      stderr: '',
      exitCode: 0,
    }),
  };
}

test('an app that publishes its window while the capture waits is captured, not reported empty', async () => {
  const snapshot = await capture(
    withVegaToolProvider(
      createVegaToolProviderStub(answeringInOrder([reply(WINDOWLESS_APP), WITH_WINDOW])),
      () => snapshotVega(VVD),
    ),
  );

  assert.ok(snapshot.nodes.length > 1, `the window was read: ${snapshot.nodes.length} nodes`);
});

test('an app that never publishes a window refuses rather than reporting the screen as empty', async () => {
  await assert.rejects(
    capture(
      withVegaToolProvider(
        createVegaToolProviderStub(answeringInOrder([reply(WINDOWLESS_APP)])),
        () => snapshotVega(VVD),
      ),
    ),
    (error: unknown) =>
      isAgentDeviceError(error) &&
      error.code === 'COMMAND_FAILED' &&
      /no window to read/.test(error.message) &&
      error.details?.reason === 'vega-app-without-window',
  );
});
