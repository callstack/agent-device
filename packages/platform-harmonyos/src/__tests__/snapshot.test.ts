import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, test } from 'vitest';
import { attachRefs } from '@agent-device/kernel/snapshot';
import { resolveRefLabel } from '@agent-device/capture-kit/snapshot-node-lookup';
import { createHarmonyHdcRunnerStub, type HarmonyHdcRunnerStub } from '../toolbox.fixtures.ts';
import { harmonyDeveloperOptionsLayout } from './arkui-settings-layout.fixture.ts';

import {
  collectArkUiNodes,
  parseArkUiBounds,
  parseHarmonyLayout,
  snapshotHarmony,
} from '../snapshot.ts';

const DEVICE = {
  platform: 'harmonyos' as const,
  id: 'harmony-1',
  name: 'HarmonyOS test device',
  kind: 'device' as const,
  target: 'mobile' as const,
  booted: true,
};

const UNBOUNDED = { maxDepth: Number.POSITIVE_INFINITY, interactiveOnly: false };

let hdc: HarmonyHdcRunnerStub;

beforeEach(() => {
  hdc = createHarmonyHdcRunnerStub();
});

/**
 * Answers the layout pull so the file the transport receives at its local path is `layout`, which
 * is what `snapshotHarmony` reads back.
 */
function scriptHarmonyLayoutDump(stub: HarmonyHdcRunnerStub, layout: unknown): void {
  const pull = stub.run;
  stub.run = async (device, args, options) => {
    if (args[0] === 'file' && args[1] === 'recv') {
      fs.writeFileSync(String(args[3]), JSON.stringify(layout), 'utf8');
    }
    return await pull(device, args, options);
  };
}

test('parseArkUiBounds converts API 24 layout bounds into a rectangle', () => {
  assert.deepEqual(parseArkUiBounds('[84,1127][1172,1295]'), {
    x: 84,
    y: 1127,
    width: 1088,
    height: 168,
  });
  assert.equal(parseArkUiBounds('[84,1127][not-a-coordinate,1295]'), undefined);
});

test('parseHarmonyLayout rejects non-object uitest documents', () => {
  assert.throws(() => parseHarmonyLayout('[]'), /invalid layout JSON/i);
});

test('collectArkUiNodes reports truncation once the emitted-node limit is reached', () => {
  const root = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'root', bounds: '[0,0][1080,2340]' },
      children: [
        { attributes: { type: 'Button', text: 'first', clickable: 'true' } },
        { attributes: { type: 'Button', text: 'second', clickable: 'true' } },
        { attributes: { type: 'Button', text: 'third', clickable: 'true' } },
      ],
    }),
  );

  const capped = collectArkUiNodes(root, { ...UNBOUNDED, maxNodes: 2 });
  assert.equal(capped.truncated, true);
  assert.deepEqual(
    capped.nodes.map((node) => node.value ?? node.type),
    ['Application', 'first'],
  );
  assert.deepEqual(capped.analysis, { rawNodeCount: 4, maxDepth: 1 });

  const uncapped = collectArkUiNodes(root, { ...UNBOUNDED, maxNodes: 5_000 });
  assert.equal(uncapped.truncated, false);
  assert.equal(uncapped.nodes.length, 4);
});

test('collectArkUiNodes keeps counting the tree below a node the limit omitted', () => {
  // The limit fills on `first`, so `branch` and everything under it is
  // omitted. `analysis` still describes the tree the device reported, so the
  // omitted subtree must reach both counters: five nodes, deepest at depth 3.
  const root = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'root', bounds: '[0,0][1080,2340]' },
      children: [
        { attributes: { type: 'Button', text: 'first', clickable: 'true' } },
        {
          attributes: { type: 'Column', text: 'branch' },
          children: [
            {
              attributes: { type: 'Row', text: 'leaf' },
              children: [{ attributes: { type: 'Text', text: 'deep' } }],
            },
          ],
        },
      ],
    }),
  );

  const capped = collectArkUiNodes(root, { ...UNBOUNDED, maxNodes: 2 });

  assert.equal(capped.truncated, true);
  assert.deepEqual(
    capped.nodes.map((node) => node.value ?? node.type),
    ['Application', 'first'],
  );
  assert.deepEqual(capped.analysis, { rawNodeCount: 5, maxDepth: 3 });
});

test('snapshotHarmony pulls a uitest layout and reports its analysis', async () => {
  scriptHarmonyLayoutDump(hdc, {
    attributes: { type: 'root', bounds: '[0,0][1080,2340]' },
    children: [{ attributes: { type: 'Button', text: 'first', clickable: 'true' } }],
  });

  const snapshot = await snapshotHarmony(hdc, DEVICE);

  assert.equal(snapshot.truncated, undefined);
  assert.deepEqual(
    snapshot.nodes.map((node) => node.value ?? node.type),
    ['Application', 'first'],
  );
  assert.deepEqual(snapshot.analysis, { rawNodeCount: 2, maxDepth: 1 });
  // Dump, pull, then cleanup: all three on the one target.
  assert.deepEqual(
    hdc.calls.map((call) => [call.kind, call.target, call.args[0]]),
    [
      ['runShell', 'harmony-1', 'uitest'],
      ['run', 'harmony-1', 'file'],
      ['runShell', 'harmony-1', 'rm'],
      ['runShell', 'harmony-1', 'hidumper'],
    ],
  );
});

/** The interactive-only capture `snapshot -i` publishes, from the real-device fixture. */
function interactiveFixtureNodes() {
  const { nodes } = collectArkUiNodes(harmonyDeveloperOptionsLayout(), {
    ...UNBOUNDED,
    maxNodes: 5_000,
    interactiveOnly: true,
  });
  return attachRefs(nodes);
}

test('plain ArkUI captions label their own nodes and preserve identifiers and values', () => {
  const { nodes } = collectArkUiNodes(
    {
      children: [
        { attributes: { type: 'Text', id: 'counterValue', text: '计数：0' } },
        { attributes: { type: 'Button', id: 'incrementButton', text: '加一', clickable: 'true' } },
        { attributes: { type: 'Button', text: 'Next', description: 'Next chapter' } },
        { attributes: { type: 'Text', originalText: '42' } },
      ],
    },
    { ...UNBOUNDED, maxNodes: 10 },
  );

  assert.deepEqual(
    nodes.slice(1).map(({ identifier, label, value }) => [identifier, label, value]),
    [
      ['counterValue', '计数：0', '计数：0'],
      ['incrementButton', '加一', '加一'],
      [undefined, 'Next chapter', 'Next'],
      [undefined, '42', '42'],
    ],
  );
});

test('editable, secure and aggregated text do not become own-caption labels', () => {
  const { nodes } = collectArkUiNodes(
    {
      children: [
        {
          attributes: { type: 'TextInput', text: 'typed' },
          children: [{ attributes: { type: 'Text', text: 'typed' } }],
        },
        {
          attributes: { type: 'Row', secure: true },
          children: [{ attributes: { type: 'Button', text: 'masked' } }],
        },
        { attributes: { type: 'TextArea', text: 'typed' } },
        { attributes: { type: 'Text', text: 'typed', editable: 'true' } },
        { attributes: { type: 'Text', text: 'masked', password: true } },
        { attributes: { type: 'Button', text: 'masked', secure: 'true' } },
        { attributes: { type: 'Text', text: '', originalText: 'hidden' } },
        { attributes: { type: 'Text', text: 'hidden', visible: false } },
        {
          attributes: { type: 'Row', text: 'example input', bounds: '[0,0][200,40]' },
          children: [
            { attributes: { type: 'TextInput', text: 'example input', clickable: 'false' } },
            { attributes: { type: 'Toggle', clickable: 'true', bounds: '[160,0][200,40]' } },
          ],
        },
        {
          attributes: { type: 'Row', bounds: '[0,40][200,80]' },
          children: [
            {
              attributes: { type: 'Column', originalText: 'example input' },
              children: [{ attributes: { type: 'Text', password: true, text: 'example input' } }],
            },
            { attributes: { type: 'Toggle', clickable: 'true', bounds: '[160,40][200,80]' } },
          ],
        },
        {
          attributes: { type: 'Button', clickable: 'true' },
          children: [
            {
              attributes: { type: 'Row', text: 'example input' },
              children: [{ attributes: { type: 'TextInput', text: 'example input' } }],
            },
          ],
        },
        {
          attributes: { type: 'Button', clickable: 'true' },
          children: [
            { attributes: { type: 'TextInput', text: 'typed' } },
            { attributes: { type: 'Text', text: 'hidden', visible: 'false' } },
          ],
        },
      ],
    },
    { ...UNBOUNDED, maxNodes: 30 },
  );

  assert.equal(nodes.length, 24);
  assert.ok(nodes.every((node) => node.label === undefined));
});

test('editable fields can borrow a genuine row title without advertising field contents', () => {
  const { nodes } = collectArkUiNodes(
    {
      children: [
        {
          attributes: { type: 'Row', bounds: '[0,0][200,40]' },
          children: [
            { attributes: { type: 'Text', id: 'emailTitle', text: 'Email' } },
            {
              attributes: {
                type: 'TextInput',
                id: 'email',
                text: '',
                clickable: 'true',
                bounds: '[80,0][200,40]',
              },
            },
          ],
        },
        {
          attributes: { type: 'Row', bounds: '[0,40][200,80]' },
          children: [
            { attributes: { type: 'Text', id: 'passwordTitle', text: 'Password' } },
            {
              attributes: {
                type: 'TextInput',
                id: 'password',
                password: true,
                text: '',
                clickable: 'true',
                bounds: '[80,40][200,80]',
              },
              children: [{ attributes: { type: 'Text', text: 'example input' } }],
            },
          ],
        },
      ],
    },
    { ...UNBOUNDED, maxNodes: 12 },
  );

  assert.deepEqual(
    nodes.filter((node) => node.label !== undefined).map((node) => [node.identifier, node.label]),
    [
      ['email', 'Email'],
      ['password', 'Password'],
    ],
  );
  assert.equal(nodes.find((node) => node.identifier === 'emailTitle')?.value, 'Email');
  assert.equal(nodes.find((node) => node.identifier === 'passwordTitle')?.value, 'Password');
});

test('a genuine row title still labels its toggle beside an editable field', () => {
  const { nodes } = collectArkUiNodes(
    {
      children: [
        {
          attributes: {
            type: 'Row',
            text: 'Example setting, example input',
            bounds: '[0,0][200,40]',
          },
          children: [
            { attributes: { type: 'Text', text: 'Example setting', id: 'title' } },
            { attributes: { type: 'TextInput', text: 'example input', clickable: 'false' } },
            {
              attributes: {
                type: 'Toggle',
                id: 'toggle',
                clickable: 'true',
                bounds: '[160,0][200,40]',
              },
            },
          ],
        },
      ],
    },
    { ...UNBOUNDED, maxNodes: 10 },
  );

  assert.equal(nodes.find((node) => node.identifier === 'title')?.value, 'Example setting');
  assert.deepEqual(
    nodes.filter((node) => node.label !== undefined).map((node) => [node.identifier, node.label]),
    [['toggle', 'Example setting']],
  );
});

test('collectArkUiNodes labels a control with the words its row renders', () => {
  const toggle = interactiveFixtureNodes().find(
    (node) => node.identifier === 'entry_toggle_usb_debug',
  );

  // ArkUI reports only the resource id on the `Toggle`; "USB debugging" is a sibling `Text` of the
  // row. The aggregated screen-reader string ("USB debugging, USB debugging summary.") is not used.
  assert.equal(toggle?.label, 'USB debugging');
  assert.equal(toggle?.identifier, 'entry_toggle_usb_debug');
});

test('collectArkUiNodes keeps a borrowed row label unique in the full snapshot', () => {
  const { nodes } = collectArkUiNodes(harmonyDeveloperOptionsLayout(), {
    ...UNBOUNDED,
    maxNodes: 5_000,
  });

  const title = 'USB debugging';
  assert.ok(nodes.some((node) => node.type === 'Text' && node.value === title));
  assert.deepEqual(
    nodes.filter((node) => node.label === title).map((node) => node.identifier),
    ['entry_toggle_usb_debug'],
  );
});

test('collectArkUiNodes labels an icon-only control with the title beside it', () => {
  const backButton = interactiveFixtureNodes().find((node) => node.type === 'Button');

  assert.equal(backButton?.label, 'Developer options');
  assert.equal(backButton?.identifier, undefined);
});

test('collectArkUiNodes leaves a control whose row renders no words unlabeled', () => {
  const toggle = interactiveFixtureNodes().find(
    (node) => node.identifier === 'entry_toggle_unlabelled',
  );

  assert.equal(toggle?.label, undefined);
  assert.equal(toggle?.identifier, 'entry_toggle_unlabelled');
});

test('collectArkUiNodes does not label a control that contains another control', () => {
  // Both nodes of a row answering with the row's own words would make every selector on the screen
  // ambiguous, and ArkUI names every such container `SwitchMenuComponent`.
  const rows = interactiveFixtureNodes().filter((node) => node.type === 'Flex');

  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((node) => node.label),
    [undefined, undefined],
  );
});

test('collectArkUiNodes gives a lone control on a full-screen page no borrowed label', () => {
  // A screen holding exactly one control (an icon-only FAB) makes every ancestor up to the capture
  // root a "container with one control". Without a bound on the row, the FAB would borrow the first
  // words of the whole document — the headline hundreds of pixels away — and a `label=` selector for
  // the headline would match the button as well.
  const loneControlLayout = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'unknown', bounds: '[0,0][1084,2412]' },
      children: [
        {
          attributes: { type: 'root', bounds: '[0,105][1084,2412]' },
          children: [
            {
              attributes: { type: 'Stack', bounds: '[0,105][1084,2412]' },
              children: [
                {
                  attributes: { type: 'Column', bounds: '[0,105][1084,900]' },
                  children: [
                    {
                      attributes: {
                        type: 'Text',
                        bounds: '[48,180][640,260]',
                        text: 'Account & security',
                      },
                    },
                  ],
                },
                {
                  attributes: {
                    type: 'Button',
                    bounds: '[888,2140][1036,2288]',
                    clickable: 'true',
                  },
                  children: [
                    { attributes: { type: 'SymbolGlyph', bounds: '[924,2176][1000,2252]' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  const { nodes } = collectArkUiNodes(loneControlLayout, { ...UNBOUNDED, maxNodes: 5_000 });

  const fab = nodes.find((node) => node.type === 'Button');
  assert.notEqual(fab, undefined);
  assert.equal(fab?.label, undefined);
  assert.equal(fab?.hittable, true);

  // Only the headline receives its own caption as a label.
  const headline = nodes.find((node) => node.value === 'Account & security');
  assert.notEqual(headline, undefined);
  assert.equal(headline?.label, 'Account & security');
  assert.deepEqual(
    nodes.filter((node) => node.label === 'Account & security').map((node) => node.type),
    ['Text'],
  );
});

test('collectArkUiNodes lends a control row words through a wrapper that hugs it', () => {
  // The bound must not over-trim: a FAB wrapped in a stack that is itself a row still reads the
  // words of that row, even when the screen container above it would reach the whole page.
  const wrappedControlLayout = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'unknown', bounds: '[0,0][1084,2412]' },
      children: [
        {
          attributes: { type: 'root', bounds: '[0,105][1084,2412]' },
          children: [
            {
              attributes: { type: 'Stack', bounds: '[0,105][1084,2412]' },
              children: [
                {
                  attributes: { type: 'Row', bounds: '[0,2100][1084,2330]' },
                  children: [
                    {
                      attributes: { type: 'Text', bounds: '[48,2160][700,2240]', text: 'Drafts' },
                    },
                    {
                      attributes: { type: 'Stack', bounds: '[864,2120][1044,2300]' },
                      children: [
                        {
                          attributes: {
                            type: 'Button',
                            bounds: '[888,2140][1036,2288]',
                            clickable: 'true',
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  const { nodes } = collectArkUiNodes(wrappedControlLayout, { ...UNBOUNDED, maxNodes: 5_000 });

  assert.equal(nodes.find((node) => node.type === 'Button')?.label, 'Drafts');
});

test('resolveRefLabel answers a HarmonyOS ref with its own row words', () => {
  const nodes = interactiveFixtureNodes();
  const backButton = nodes.find((node) => node.type === 'Button')!;

  // Without a label of its own, the nearest labelled node in the merged capture was the status-bar
  // window's bridge view, 136 px above the back button (#4907).
  assert.equal(resolveRefLabel(backButton, nodes), 'Developer options');
});

test('collectArkUiNodes reports checked state only for checkable controls', () => {
  const root = parseHarmonyLayout(JSON.stringify(harmonyDeveloperOptionsLayout()));
  const { nodes } = collectArkUiNodes(root, { ...UNBOUNDED, maxNodes: 5_000 });

  const usbDebugToggle = nodes.find((node) => node.identifier === 'entry_toggle_usb_debug');
  const unlabelledToggle = nodes.find((node) => node.identifier === 'entry_toggle_unlabelled');
  const titleText = nodes.find(
    (node) => node.type === 'Text' && node.value === 'Developer options',
  );

  assert.ok(usbDebugToggle);
  assert.ok(unlabelledToggle);
  assert.ok(titleText);
  assert.equal(usbDebugToggle.checked, true);
  assert.equal(unlabelledToggle.checked, undefined);
  assert.equal(titleText.checked, undefined);

  // ArkUI emits `checked` on non-checkable nodes too; ignore it when `checkable` is not true,
  // omit `checked` when a checkable node does not report a boolean value, and accept JSON booleans.
  const synthetic = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'root', bounds: '[0,0][1080,2340]' },
      children: [
        {
          attributes: {
            type: 'Button',
            text: 'Save',
            checkable: 'false',
            checked: 'true',
          },
        },
        {
          attributes: {
            type: 'Checkbox',
            id: 'string-unchecked',
            checkable: 'true',
            checked: 'false',
          },
        },
        {
          attributes: {
            type: 'Checkbox',
            id: 'missing-checked',
            checkable: 'true',
          },
        },
        {
          attributes: {
            type: 'Toggle',
            id: 'json-bool-toggle',
            checkable: true,
            checked: true,
            enabled: false,
            focused: true,
            visible: false,
            clickable: true,
          },
        },
      ],
    }),
  );
  const syntheticNodes = collectArkUiNodes(synthetic, {
    ...UNBOUNDED,
    maxNodes: 5_000,
  }).nodes;
  const saveButton = syntheticNodes.find((node) => node.type === 'Button');
  const stringUnchecked = syntheticNodes.find((node) => node.identifier === 'string-unchecked');
  const missingChecked = syntheticNodes.find((node) => node.identifier === 'missing-checked');
  const jsonBoolToggle = syntheticNodes.find((node) => node.identifier === 'json-bool-toggle');
  assert.ok(saveButton);
  assert.ok(stringUnchecked);
  assert.ok(missingChecked);
  assert.ok(jsonBoolToggle);
  assert.equal(saveButton.checked, undefined);
  assert.equal(stringUnchecked.checked, false);
  assert.equal(missingChecked.checked, undefined);
  assert.equal(jsonBoolToggle.checked, true);
  assert.equal(jsonBoolToggle.enabled, false);
  assert.equal(jsonBoolToggle.focused, true);
  assert.equal(jsonBoolToggle.visibleToUser, false);
  assert.equal(jsonBoolToggle.hittable, true);
});

test('collectArkUiNodes marks ArkUI editable fields as editable without flagging secure-only nodes', () => {
  const root = parseHarmonyLayout(
    JSON.stringify({
      attributes: { type: 'root', bounds: '[0,0][1080,2340]' },
      children: [
        { attributes: { type: 'TextInput', text: 'hello' } },
        { attributes: { type: 'TextInput', text: 'readonly', editable: 'false' } },
        { attributes: { type: 'TextArea', text: 'locked', editable: false } },
        { attributes: { type: 'Search', text: 'disabled-search', editable: 'false' } },
        { attributes: { type: 'RichEditor', text: 'body' } },
        { attributes: { type: 'Text', text: 'custom', editable: 'true' } },
        { attributes: { type: 'Text', text: 'plain' } },
        { attributes: { type: 'Text', text: 'masked-text', password: true } },
        { attributes: { type: 'Button', text: 'masked-button', secure: 'true' } },
        { attributes: { type: 'Button', text: 'Submit', clickable: 'true' } },
      ],
    }),
  );

  const { nodes } = collectArkUiNodes(root, { ...UNBOUNDED, maxNodes: 5_000 });
  const requireByValue = (value: string) => {
    const node = nodes.find((candidate) => candidate.value === value);
    assert.ok(node, `expected node with value ${value}`);
    return node;
  };
  const richEditor = nodes.find((node) => node.type === 'RichEditor');
  assert.ok(richEditor);

  assert.equal(requireByValue('hello').editable, true);
  assert.equal(requireByValue('readonly').editable, false);
  assert.equal(requireByValue('locked').editable, false);
  assert.equal(requireByValue('disabled-search').editable, false);
  assert.equal(richEditor.editable, true);
  assert.equal(requireByValue('custom').editable, true);
  assert.equal(requireByValue('plain').editable, undefined);
  assert.equal(requireByValue('masked-text').editable, undefined);
  assert.equal(requireByValue('masked-button').editable, undefined);
  assert.equal(requireByValue('Submit').editable, undefined);
});
