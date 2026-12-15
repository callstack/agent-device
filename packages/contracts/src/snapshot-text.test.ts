import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  androidFieldValue,
  isFillableType,
  isNativeIosSnapshotBarNode,
  snapshotBarKind,
} from './snapshot-text.ts';

const fieldValues = JSON.parse(
  readFileSync(
    new URL('../../../contracts/fixtures/android-field-values.json', import.meta.url),
    'utf8',
  ),
) as {
  cases: { name: string; input: Parameters<typeof androidFieldValue>[0]; value: string | null }[];
};

test.each(fieldValues.cases)('Android field value contract: $name', ({ input, value }) => {
  expect(androidFieldValue(input)).toBe(value ?? undefined);
});

test('unknown fillable type does not establish Android field content', () => {
  expect(isFillableType('', 'android')).toBe(true);
  expect(androidFieldValue({ type: '', text: 'Static label' })).toBeUndefined();
});

test('Vega identifies text fields by the Automation Toolkit edit role', () => {
  expect(isFillableType('edit', 'vega')).toBe(true);
  expect(isFillableType('button', 'vega')).toBe(false);
  expect(isFillableType('edit', 'web')).toBe(false);
});

test('a web text input is fillable by its ARIA role, a button is not', () => {
  expect(isFillableType('textbox', 'web')).toBe(true);
  expect(isFillableType('searchbox', 'web')).toBe(true);
  expect(isFillableType('button', 'web')).toBe(false);
});

// The full bar identity lives here, bottom navigation included, so consumers that publish a
// persistent-bar fact read one vocabulary instead of matching platform role strings themselves.
test.each([
  { name: 'an iOS tab bar type', node: { type: 'TabBar' }, kind: 'tab-bar' },
  {
    name: 'a UIKit class in role beside a generic type',
    node: { type: 'Other', role: 'UINavigationBar' },
    kind: 'navigation-bar',
  },
  {
    name: 'a toolbar in subrole only',
    node: { type: 'Other', subrole: 'AXToolbar' },
    kind: 'toolbar',
  },
  {
    name: 'an Android bottom navigation view',
    node: { type: 'com.google.android.material.bottomnavigation.BottomNavigationView' },
    kind: 'bottom-navigation',
  },
])('snapshotBarKind reads $name', ({ node, kind }) => {
  const producer = kind === 'bottom-navigation' ? 'android-uiautomator' : 'apple-runner';
  expect(snapshotBarKind(node, producer)).toBe(kind);
  expect(isNativeIosSnapshotBarNode(node, producer)).toBe(kind !== 'bottom-navigation');
  expect(snapshotBarKind(node, 'cdp-dom')).toBeUndefined();
});

test.each([
  { type: 'Button', role: 'UIButton' },
  { type: 'HomeToolbarView' },
  { type: 'Other', role: 'BottomTabBar' },
])('a non-bar node reads no bar kind for %j', (node) => {
  expect(snapshotBarKind(node, 'apple-runner')).toBeUndefined();
  expect(isNativeIosSnapshotBarNode(node, 'apple-runner')).toBe(false);
});
