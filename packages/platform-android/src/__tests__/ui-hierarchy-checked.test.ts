import { expect, test } from 'vitest';
import { buildUiHierarchySnapshot } from '../ui-hierarchy.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

// A settings row: a switch the helper reports as checkable beside a label that is not. The helper
// writes `checked` only on the checkable node, with both answers.
function togglesXml(wifiChecked: boolean): string {
  return `<hierarchy>
    <node class="android.widget.LinearLayout" resource-id="toggles" bounds="[0,0][400,200]"
      window-index="0" window-type="1" window-layer="1" window-active="true" window-focused="true"
      window-bounds="[0,0][400,800]" visible-to-user="true" enabled="true">
      <node class="android.widget.TextView" resource-id="wifi-label" text="Wi-Fi"
        bounds="[0,0][200,100]" enabled="true" visible-to-user="true" />
      <node class="android.widget.Switch" resource-id="wifi-switch" content-desc="Wi-Fi switch"
        bounds="[200,0][400,100]" clickable="true" enabled="true" visible-to-user="true"
        checked="${wifiChecked}" />
      <node class="android.widget.RadioButton" resource-id="size-small" text="Small"
        bounds="[0,100][400,200]" clickable="true" enabled="true" visible-to-user="true"
        checked="false" />
    </node>
  </hierarchy>`;
}

// A helper older than the `checked` attribute, or a switch it did not report as checkable.
const UNREPORTED_CHECKED_XML =
  '<hierarchy><node class="android.widget.Switch" resource-id="legacy-switch" content-desc="Wi-Fi"' +
  ' bounds="[200,0][400,100]" clickable="true" enabled="true" visible-to-user="true" /></hierarchy>';

function toggleNodes(raw: boolean, interactiveOnly = false, wifiChecked = true) {
  const { nodes } = buildUiHierarchySnapshot(
    parseUiHierarchyXml(togglesXml(wifiChecked)),
    undefined,
    { raw, interactiveOnly },
  );
  const byId = (identifier: string) => nodes.find((node) => node.identifier === identifier);
  return { label: byId('wifi-label'), wifi: byId('wifi-switch'), small: byId('size-small') };
}

test.each([
  { raw: false, interactiveOnly: false },
  { raw: false, interactiveOnly: true },
  { raw: true, interactiveOnly: false },
  { raw: true, interactiveOnly: true },
])(
  'checked state reaches snapshot nodes in every projection (raw=$raw, -i=$interactiveOnly)',
  ({ raw, interactiveOnly }) => {
    const { wifi, small } = toggleNodes(raw, interactiveOnly);
    expect(wifi?.checked).toBe(true);
    expect(small?.checked).toBe(false);
  },
);

test.each([true, false])('the switch answers the state the helper observed (%s)', (wifiChecked) => {
  expect(toggleNodes(false, false, wifiChecked).wifi?.checked).toBe(wifiChecked);
});

test('attrs answer explicit false where a node that cannot be checked answers nothing', () => {
  // Serialized, because that is the answer an agent reads: an unavailable fact drops the key
  // while JSON encodes an observed `false`.
  const { label, small } = toggleNodes(false);
  expect(JSON.parse(JSON.stringify(small)).checked).toBe(false);
  expect(JSON.parse(JSON.stringify(label))).not.toHaveProperty('checked');
});

test('an unreported checked state stays unknown instead of becoming false', () => {
  const node = buildUiHierarchySnapshot(parseUiHierarchyXml(UNREPORTED_CHECKED_XML), undefined, {
    raw: false,
  }).nodes.find((node) => node.identifier === 'legacy-switch');
  expect(node).toBeDefined();
  expect(node?.checked).toBeUndefined();
});

const TITLE = `<node class="android.widget.TextView" resource-id="android:id/title" text="2 minutes"
  bounds="[100,0][300,100]" enabled="true" visible-to-user="true" />`;

function control(type: string, checked: boolean | undefined, attributes = ''): string {
  return `<node class="${type}" resource-id="android:id/checkbox" bounds="[0,0][100,100]"
    enabled="true" visible-to-user="true" ${attributes}
    ${checked === undefined ? '' : `checked="${checked}"`} />`;
}

function rowNodes(
  controls: string,
  { row = 'clickable="true" focusable="true"', interactiveOnly = true, raw = false } = {},
) {
  const xml = `<hierarchy>
    <node class="android.widget.ScrollView" bounds="[0,0][400,800]" focusable="true"
      enabled="true" visible-to-user="true">
      <node class="android.widget.LinearLayout" bounds="[0,0][400,100]" enabled="true"
        visible-to-user="true" ${row}>${controls}${TITLE}</node>
    </node>
  </hierarchy>`;
  return buildUiHierarchySnapshot(parseUiHierarchyXml(xml), undefined, { interactiveOnly, raw })
    .nodes;
}

function checkedTypes(nodes: ReturnType<typeof rowNodes>) {
  return nodes.filter((node) => node.checked !== undefined).map((node) => node.type);
}

const RADIO = 'android.widget.RadioButton';

test.each([RADIO, 'android.widget.Switch', 'android.widget.CheckBox', 'org.example.Switch'])(
  'interactive projection reads the state of an unnamed %s off its tappable row',
  (type) => {
    for (const checked of [true, false]) {
      const nodes = rowNodes(control(type, checked));
      const row = nodes.find((node) => node.type === 'android.widget.LinearLayout');
      expect(row?.checked).toBe(checked);
      expect(nodes.map((node) => ({ ...node, checked: undefined }))).toEqual(
        rowNodes(control(type, undefined)).map((node) => ({ ...node, checked: undefined })),
      );
    }
  },
);

test.each([
  { name: 'two controls', controls: control(RADIO, true) + control(RADIO, false) },
  {
    name: 'two controls when one reports no state',
    controls: control(RADIO, true) + control(RADIO, undefined),
  },
  {
    name: 'a control drawn outside the row',
    controls: control(RADIO, true).replace('[0,0][100,100]', '[0,200][100,300]'),
  },
  { name: 'a checkable image', controls: control('android.widget.ImageButton', true) },
  {
    name: 'a plain view that a regular snapshot leaves out',
    controls: control('android.view.View', true, 'role-description="Switch"'),
  },
  {
    name: 'a hidden control',
    controls: control(RADIO, true).replace('user="true"', 'user="false"'),
  },
  { name: 'a row nobody can tap', controls: control(RADIO, true), row: '' },
])('interactive projection reads no state off $name', ({ controls, row }) => {
  expect(checkedTypes(rowNodes(controls, row === undefined ? {} : { row }))).toEqual([]);
});

test('a control with its own line keeps the state to itself', () => {
  const tappable = control('android.widget.Switch', true, 'clickable="true"');
  expect(checkedTypes(rowNodes(tappable))).toEqual(['android.widget.Switch']);
  const named = control(RADIO, true, 'text="Small"');
  expect(checkedTypes(rowNodes(named))).toEqual([RADIO]);
});

test('a wrapper that only takes focus does not hide the state from the row', () => {
  const wrapper = `<node class="android.widget.FrameLayout" bounds="[0,0][100,100]" focusable="true"
    enabled="true" visible-to-user="true">${control(RADIO, true)}</node>`;
  expect(checkedTypes(rowNodes(wrapper))).toEqual(['android.widget.LinearLayout']);
});

test('a tappable part of a row keeps the state of its own control', () => {
  const part = `<node class="android.widget.FrameLayout" bounds="[0,0][100,100]" clickable="true"
    enabled="true" visible-to-user="true">${control(RADIO, true)}</node>`;
  expect(checkedTypes(rowNodes(part))).toEqual(['android.widget.FrameLayout']);
});

test.each([{ interactiveOnly: false }, { interactiveOnly: false, raw: true }, { raw: true }])(
  'other projections keep the state on the control (%o)',
  (options) => {
    expect(checkedTypes(rowNodes(control(RADIO, true), options))).toEqual([RADIO]);
  },
);
