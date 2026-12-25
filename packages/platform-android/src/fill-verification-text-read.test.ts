import { expect, test } from 'vitest';
import { readAndroidTextAtPointInHierarchy } from './fill-verification.ts';
import { androidUiHierarchyEntries } from './ui-hierarchy.ts';

type TailOf<F> = F extends (first: never, ...rest: infer R) => unknown ? R : never;
const readTextInXml = (xml: string, ...rest: TailOf<typeof readAndroidTextAtPointInHierarchy>) =>
  readAndroidTextAtPointInHierarchy(androidUiHierarchyEntries(xml), ...rest);
const row = (id: string, text: string, bounds: string) =>
  `<node package="com.example" resource-id="${id}" class="android.widget.TextView" text="${text}" bounds="${bounds}"/>`;
const identity = {
  identifier: 'com.example:id/title',
  bundleId: 'com.example',
  type: 'android.widget.TextView',
};

test('a shared row resource id uses the live text at the requested point', () => {
  const xml = `<hierarchy>${row(identity.identifier, 'first live', '[0,0][200,100]')}${row(identity.identifier, 'second live', '[0,100][200,200]')}</hierarchy>`;
  expect(readTextInXml(xml, 10, 150, identity)).toBe('second live');
});

test('a missing or ambiguous identity preserves a readable point', () => {
  const xml = `<hierarchy>${row(identity.identifier, 'first', '[0,0][200,100]')}${row(identity.identifier, 'second', '[0,100][200,200]')}${row('other', 'point value', '[0,200][200,300]')}</hierarchy>`;
  expect(readTextInXml(xml, 10, 250, identity)).toBe('point value');
  expect(readTextInXml(xml, 10, 250, { ...identity, identifier: 'missing' })).toBe('point value');
});

test('a unique identity can still read a field that moved away from the recorded point', () => {
  const xml = `<hierarchy>${row(identity.identifier, 'moved live', '[0,100][200,200]')}</hierarchy>`;
  expect(readTextInXml(xml, 10, 10, identity)).toBe('moved live');
});

test('a moved Compose container reads by its published button role', () => {
  const xml = `<hierarchy>
    <node package="com.example" class="android.widget.Button" text="other button" bounds="[0,0][200,100]"/>
    <node package="com.example" resource-id="submit" class="android.view.View" clickable="true" text="Submit" bounds="[0,100][200,200]">
      <node class="android.widget.Button" bounds="[0,100][200,200]"/>
    </node>
  </hierarchy>`;
  const target = { identifier: 'submit', bundleId: 'com.example', type: 'android.widget.Button' };
  expect(readTextInXml(xml, 10, 10, target)).toBe('Submit');
  expect(readTextInXml(xml, 10, 10, { ...target, type: 'android.widget.EditText' })).toBeNull();
});

test('the point read accepts a Compose container published with the target role', () => {
  const xml = `<hierarchy>
    <node package="com.example" class="android.view.View" clickable="true" text="Submit" bounds="[0,0][200,100]">
      <node class="android.widget.Button" bounds="[0,0][200,100]"/>
    </node>
  </hierarchy>`;
  const target = { identifier: 'missing', bundleId: 'com.example', type: 'android.widget.Button' };
  expect(readTextInXml(xml, 10, 10, target)).toBe('Submit');
});
