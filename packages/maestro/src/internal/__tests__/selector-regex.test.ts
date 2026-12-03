import { expect, test } from 'vitest';
import { literalFromMaestroRegex, matchesMaestroRegex } from '../selector-regex.ts';

test('matches Maestro regex as case-insensitive full patterns', () => {
  expect(matchesMaestroRegex('Item 22\nready', String.raw`item \d{2}.+ready`)).toBe(true);
  expect(matchesMaestroRegex('Item 22 ready later', 'Item 22 ready')).toBe(false);
  expect(matchesMaestroRegex('Item [ready', 'item [ready')).toBe(true);
});

const unsafe = { details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }) };

test.each([
  '(a+)+$',
  '(a|a)+$',
  '(a*)*b',
  'a*b*a*',
  'a+(?:|a)a+b',
  String.raw`(\w+)\1`,
  '(?=a)a',
  '.*a.*b.*',
  `${'a?'.repeat(40)}${'a'.repeat(40)}`,
])('refuses catastrophic pattern %s', (pattern) => {
  expect(() => matchesMaestroRegex('aaaa', pattern)).toThrowError(expect.objectContaining(unsafe));
});

test.each([
  [String.raw`\d+ of \d+`, '3 of 10'],
  [String.raw`\w+ \w+`, 'Hello world'],
  [String.raw`\S+ \S+`, 'Hello world'],
  ['(Login|Sign in)', 'sign in'],
  ['.*ready.*', 'Item is ready now'],
])('accepts common pattern %s', (pattern, value) => {
  expect(matchesMaestroRegex(value, pattern)).toBe(true);
});

test('refuses regex patterns and values over the length caps', () => {
  expect(() => matchesMaestroRegex('a', `${'a'.repeat(256)}.*`)).toThrowError(
    expect.objectContaining(unsafe),
  );
  expect(() => matchesMaestroRegex('a'.repeat(4097), 'a+')).toThrowError(
    expect.objectContaining(unsafe),
  );
});

test('compares patterns without regex syntax as literals', () => {
  const long = 'x'.repeat(1000);
  expect(matchesMaestroRegex(long.toUpperCase(), long)).toBe(true);
  expect(matchesMaestroRegex('y', long)).toBe(false);
});

test('extracts only patterns that are exact literals', () => {
  expect(literalFromMaestroRegex('checkout-submit')).toBe('checkout-submit');
  expect(literalFromMaestroRegex(String.raw`price\.usd`)).toBe('price.usd');
  expect(literalFromMaestroRegex(String.raw`item \d{2}`)).toBeUndefined();
  expect(literalFromMaestroRegex('item [ready')).toBe('item [ready');
});
