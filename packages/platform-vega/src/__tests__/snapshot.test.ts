import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseVegaPageSource, snapshotVega } from '../snapshot.ts';
import type { SnapshotOptions } from '@agent-device/contracts/interactor-types';
import {
  createLocalVegaToolProvider,
  withVegaToolProvider,
  type VegaCliAdapter,
} from '../tool-provider.ts';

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

function runnerReplying(stdout: string): VegaCliAdapter {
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
    createLocalVegaToolProvider(runnerReplying(stdout)),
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
