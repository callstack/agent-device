import { expect, test } from 'vitest';
import { compileMaestroRegex, literalFromMaestroRegex } from '../selector-regex.ts';

const matches = (value: string, pattern: string) => compileMaestroRegex(pattern)(value);

test.each([
  [String.raw`item \d{2}.+ready`, 'Item 22\nready'],
  [String.raw`Item \d+`, 'header\nItem 22\nfooter'],
  ['^item.$', 'ITEM\n'],
  ['item 2(2|3)', 'Item 22 ready later'],
  [String.raw`caf\u00e9`, 'CAFÉ'],
])('maps %s to the JavaScript ^(?:pattern)$ ims result', (pattern, value) => {
  expect(matches(value, pattern)).toBe(new RegExp(`^(?:${pattern})$`, 'ims').test(value));
});

test('compares invalid JavaScript patterns and patterns without regex syntax as literals', () => {
  expect(matches('Item [ready', 'item [ready')).toBe(true);
  const long = 'x'.repeat(1000);
  expect(matches(long.toUpperCase(), long)).toBe(true);
  expect(matches('y', long)).toBe(false);
});

test('matches a regex-free pattern against one line of multi-line text', () => {
  expect(matches('Item 22\nready', 'item 22')).toBe(true);
  expect(matches('header\r\nItem 22', 'ITEM 22')).toBe(true);
  expect(matches('Item 223\nready', 'item 22')).toBe(false);
});

test.each([
  ['.*Welcome.*back.*', 'Oh, welcome Ann, glad to have you back!'],
  ['Welcome( back)?', 'Welcome back'],
  ['(Sign in|Log in)', 'log in'],
  [String.raw`\d+ of \d+`, '3 of 10'],
  ['.*ready', `${'x'.repeat(10_000)} ready`],
])('matches %s', (pattern, value) => {
  expect(matches(value, pattern)).toBe(true);
});

test.each(['(a+)+$', '(a|a)*b'])(
  'matches %s over a non-matching input in linear time',
  (pattern) => {
    const started = performance.now();
    expect(matches(`${'a'.repeat(30)}!`, pattern)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  },
);

test.each([String.raw`(\w+)\1`, '(?=a)a', '(?<=a)b', `${'a'.repeat(256)}.*`])(
  'refuses %s with the typed reason',
  (pattern) => {
    expect(() => compileMaestroRegex(pattern)).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
      }),
    );
  },
);

test('reports which limit a refused pattern exceeded', () => {
  expect(() => compileMaestroRegex(`${'a'.repeat(300)}.*`)).toThrowError(
    expect.objectContaining({
      details: expect.objectContaining({ limit: 'pattern_length', patternLength: 302 }),
    }),
  );
  expect(() => compileMaestroRegex('(?=a)a')).toThrowError(
    expect.objectContaining({ details: expect.objectContaining({ limit: 'syntax' }) }),
  );
});

test('extracts only patterns that are exact literals', () => {
  expect(literalFromMaestroRegex('checkout-submit')).toBe('checkout-submit');
  expect(literalFromMaestroRegex(String.raw`price\.usd`)).toBe('price.usd');
  expect(literalFromMaestroRegex(String.raw`item \d{2}`)).toBeUndefined();
  expect(literalFromMaestroRegex('item [ready')).toBe('item [ready');
});

test('anchors on every JavaScript line terminator', () => {
  const matches = compileMaestroRegex('^Save$');
  for (const terminator of ['\r\n', '\r', '\u2028', '\u2029']) {
    expect(matches(`Save${terminator}Now`)).toBe(true);
  }
});

test('matches patterns that name a line terminator', () => {
  expect(matches('Line 1\r\nLine 2', 'Line 1\r\nLine 2')).toBe(true);
  expect(matches('Line 1\r\nLine 2', String.raw`Line 1\r\nLine 2`)).toBe(true);
  expect(matches('Header\nLine 1\nLine 2\nFooter', 'Line 1\nLine 2')).toBe(true);
  expect(matches('Header\nLine 1\nLine 2x', 'Line 1\nLine 2')).toBe(false);
  expect(matches('a b', String.raw`a b`)).toBe(true);
  expect(matches('a\rb', 'a(\r|x)b')).toBe(true);
});

test('matches whitespace classes against ASCII whitespace only, like Maestro', () => {
  expect(matches('Hello World', String.raw`Hello\sWorld`)).toBe(true);
  expect(matches('Hello\u00a0World', String.raw`Hello\sWorld`)).toBe(false);
  expect(matches('10:30\u202fAM', String.raw`\d+:\d+\sAM`)).toBe(false);
  expect(matches('a\u00a0b', String.raw`a\Sb`)).toBe(true);
});
