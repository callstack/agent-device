import { expect, test } from 'vitest';
import { literalFromMaestroRegex, matchesMaestroRegex } from '../selector-regex.ts';

test('matches Maestro regex as case-insensitive full patterns', () => {
  expect(matchesMaestroRegex('Item 22\nready', String.raw`item \d\d.+ready`)).toBe(true);
  expect(() => matchesMaestroRegex('Item 22\nready', String.raw`item \d{2}.+ready`)).toThrow();
  expect(matchesMaestroRegex('Item 22 ready later', 'Item 22 ready')).toBe(false);
  expect(matchesMaestroRegex('Item \\', 'item \\')).toBe(true);
});

test.each([
  '(a+)+',
  '(a|aa)+',
  'a*a*',
  '(a+){2}',
  String.raw`(a+)\1`,
  '(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)',
])('refuses a backtracking Maestro selector pattern %s', (pattern) => {
  expect(() => matchesMaestroRegex(`${'a'.repeat(4096)}X`, pattern)).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('extracts only patterns that are exact literals', () => {
  expect(literalFromMaestroRegex('checkout-submit')).toBe('checkout-submit');
  expect(literalFromMaestroRegex(String.raw`price\.usd`)).toBe('price.usd');
  expect(literalFromMaestroRegex(String.raw`item \d{2}`)).toBeUndefined();
  expect(literalFromMaestroRegex('item [ready')).toBe('item [ready');
});

test('long device labels do not invalidate a bounded selector', () => {
  expect(matchesMaestroRegex('a'.repeat(8193), 'item')).toBe(false);
  expect(matchesMaestroRegex('item', 'item')).toBe(true);
});

test('escaped brackets and braces match literal node text', () => {
  expect(matchesMaestroRegex('a(b', String.raw`a\(b`)).toBe(true);
  expect(matchesMaestroRegex('price {2}', String.raw`price \{2\}`)).toBe(true);
  expect(() => matchesMaestroRegex('price 22', String.raw`price {2}`)).toThrow();
});

test('validates the pattern before normalized literal matching', () => {
  expect(matchesMaestroRegex('  Save  now ', 'save now')).toBe(true);
  expect(() => matchesMaestroRegex('a'.repeat(257), 'a'.repeat(257))).toThrow();
  expect(() => matchesMaestroRegex('a*a*', 'a*a*')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});
