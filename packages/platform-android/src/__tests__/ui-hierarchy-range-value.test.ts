import { expect, test } from 'vitest';
import { androidUiHierarchyEntries, buildUiHierarchySnapshot } from '../ui-hierarchy.ts';
import { readAndroidScreenReaderFacts } from '../ui-hierarchy-node.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

function snapshotNodes(xml: string, raw = false, interactiveOnly = false) {
  return buildUiHierarchySnapshot(parseUiHierarchyXml(xml), undefined, { raw, interactiveOnly })
    .nodes;
}

function byId(xml: string, identifier: string, raw = false, interactiveOnly = false) {
  return snapshotNodes(xml, raw, interactiveOnly).find((node) => node.identifier === identifier);
}

// SystemUI BrightnessDialog / AOSP SeekBar reports its current level via state-description.
test.each([
  { raw: false, interactiveOnly: false },
  { raw: false, interactiveOnly: true },
  { raw: true, interactiveOnly: false },
])(
  'SeekBar preserves state-description as snapshot value (raw=$raw, -i=$interactiveOnly)',
  ({ raw, interactiveOnly }) => {
    const xml = `<hierarchy>
      <node class="android.widget.FrameLayout" resource-id="root" bounds="[0,0][400,200]"
        window-index="0" window-type="1" window-layer="1" window-active="true" window-focused="true"
        window-bounds="[0,0][400,200]" visible-to-user="true" enabled="true">
        <node class="android.widget.SeekBar" resource-id="brightness-slider"
          content-desc="Display brightness" state-description="83%" range="true"
          bounds="[0,0][400,100]" clickable="true" focusable="true" enabled="true"
          visible-to-user="true" />
      </node>
    </hierarchy>`;
    const slider = byId(xml, 'brightness-slider', raw, interactiveOnly);
    expect(slider?.label).toBe('Display brightness');
    expect(slider?.value).toBe('83%');
  },
);

test('SeekBar reads state-description even when ax-id is absent', () => {
  const xml = `<hierarchy>
    <node class="android.widget.SeekBar" resource-id="volume-slider"
      content-desc="Media volume" state-description="42%"
      bounds="[0,0][400,100]" focusable="true" enabled="true" visible-to-user="true" />
  </hierarchy>`;
  expect(byId(xml, 'volume-slider')?.value).toBe('42%');
});

test('RangeInfo-only sliders format percentage from range-min, range-max, and range-current', () => {
  const xml = `<hierarchy>
    <node class="android.widget.FrameLayout" resource-id="root" bounds="[0,0][400,600]"
      window-index="0" window-type="1" window-layer="1" window-active="true" window-focused="true"
      window-bounds="[0,0][400,600]" visible-to-user="true" enabled="true">
      <node class="android.widget.SeekBar" resource-id="rn-slider" content-desc="Opacity"
        range="true" range-type="0" range-min="0.0" range-max="100.0" range-current="65.0"
        bounds="[0,0][400,100]" focusable="true" enabled="true" visible-to-user="true" />
      <node class="android.view.View" resource-id="compose-slider" content-desc="Threshold"
        range="true" range-type="1" range-min="0.0" range-max="1.0" range-current="0.65"
        bounds="[0,100][400,200]" focusable="true" enabled="true" visible-to-user="true" />
      <node class="android.view.View" resource-id="offset-slider" content-desc="Level"
        range="true" range-type="0" range-min="10.0" range-max="20.0" range-current="15.0"
        bounds="[0,200][400,300]" focusable="true" enabled="true" visible-to-user="true" />
      <node class="android.widget.SeekBar" resource-id="precedence-slider" content-desc="Zoom"
        state-description="High" range="true" range-type="0" range-min="0.0" range-max="100.0"
        range-current="65.0" bounds="[0,300][400,400]" focusable="true" enabled="true"
        visible-to-user="true" />
      <node class="android.widget.SeekBar" resource-id="degenerate-slider" content-desc="Static"
        range="true" range-type="1" range-min="5.0" range-max="5.0" range-current="5.0"
        bounds="[0,400][400,500]" focusable="true" enabled="true" visible-to-user="true" />
      <node class="android.widget.SeekBar" resource-id="bounds-missing-slider"
        content-desc="Legacy" range="true"
        bounds="[0,500][400,600]" focusable="true" enabled="true" visible-to-user="true" />
    </node>
  </hierarchy>`;
  expect(byId(xml, 'rn-slider')?.value).toBe('65%');
  expect(byId(xml, 'compose-slider')?.value).toBe('65%');
  expect(byId(xml, 'offset-slider')?.value).toBe('50%');
  expect(byId(xml, 'precedence-slider')?.value).toBe('High');
  expect(byId(xml, 'degenerate-slider')?.value).toBe('5');
  expect(byId(xml, 'bounds-missing-slider')?.value).toBeUndefined();
});

test('non-range nodes keep existing value behavior', () => {
  const xml = `<hierarchy>
    <node class="android.widget.FrameLayout" resource-id="root" bounds="[0,0][400,400]"
      window-index="0" window-type="1" window-layer="1" window-active="true" window-focused="true"
      window-bounds="[0,0][400,400]" visible-to-user="true" enabled="true">
      <node class="android.widget.TextView" resource-id="plain-label" text="Brightness"
        bounds="[0,0][400,100]" enabled="true" visible-to-user="true" />
      <node class="android.widget.Switch" resource-id="wifi-switch" content-desc="Wi-Fi"
        state-description="On" checked="true"
        bounds="[0,100][400,200]" clickable="true" enabled="true" visible-to-user="true" />
      <node class="android.widget.EditText" resource-id="name-field" text="Ada"
        editable="true" hint-showing="false"
        bounds="[0,200][400,300]" focusable="true" enabled="true" visible-to-user="true" />
      <node class="android.widget.EditText" resource-id="hint-field" text="Enter name"
        editable="true" hint-showing="true"
        bounds="[0,300][400,400]" focusable="true" enabled="true" visible-to-user="true" />
    </node>
  </hierarchy>`;
  expect(byId(xml, 'plain-label')?.value).toBeUndefined();
  expect(byId(xml, 'wifi-switch')?.value).toBeUndefined();
  expect(byId(xml, 'name-field')?.value).toBe('Ada');
  expect(byId(xml, 'hint-field')?.value).toBe('');
});

test('screen-reader metadata keeps boolean stateDescription and range flags', () => {
  const xml = `<hierarchy>
    <node ax-id="1" class="android.widget.SeekBar" resource-id="slider"
      state-description="83%" range="true" range-type="0" range-min="0.0" range-max="100.0"
      range-current="83.0" bounds="[0,0][400,100]" visible-to-user="true" />
  </hierarchy>`;
  const [entry] = [...androidUiHierarchyEntries(xml)];
  expect(entry?.node.screenReader?.stateDescription).toBe(true);
  expect(entry?.node.screenReader?.range).toBe(true);
  expect(entry?.node.stateDescription).toBe('83%');
  expect(entry?.node.rangeInfo).toEqual({ type: 0, min: 0, max: 100, current: 83 });

  const tree = parseUiHierarchyXml(xml);
  const facts = readAndroidScreenReaderFacts(tree.children[0]!);
  expect(facts?.stateDescription).toBe(true);
  expect(facts?.range).toBe(true);
});
