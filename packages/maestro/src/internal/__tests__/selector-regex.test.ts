import { RegExpParser } from '@eslint-community/regexpp';
import { expect, test, vi } from 'vitest';
import { literalFromMaestroRegex, matchesMaestroRegex } from '../selector-regex.ts';

test('matches Maestro regex as case-insensitive full patterns', () => {
  expect(matchesMaestroRegex('Item 22\nready', String.raw`item \d\d.+ready`)).toBe(true);
  expect(matchesMaestroRegex('Item 22\nready', String.raw`item \d{2}.+ready`)).toBe(true);
  expect(matchesMaestroRegex('Item 22 ready later', 'Item 22 ready')).toBe(false);
  expect(matchesMaestroRegex('Item \\', 'item \\')).toBe(true);
  expect(matchesMaestroRegex('Sign in', '.*Sign in.*')).toBe(true);
  expect(matchesMaestroRegex('candidate-low', 'candidate-(low|high)')).toBe(true);
  expect(matchesMaestroRegex('item 22', String.raw`item [0-9]+`)).toBe(true);
  expect(matchesMaestroRegex('Item 22 ready', String.raw`Item \d+\s+ready`)).toBe(true);
  expect(matchesMaestroRegex('Item 8', String.raw`Item \8`)).toBe(true);
});

test.each([
  '(a+)+',
  '(a|aa)+',
  'a*a*',
  'a*b*a*',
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

test('long device labels keep literal matches but cannot silently pass regex absence', () => {
  expect(matchesMaestroRegex('a'.repeat(8193), 'item')).toBe(false);
  expect(matchesMaestroRegex('a'.repeat(8193), 'a'.repeat(8193))).toBe(true);
  expect(() => matchesMaestroRegex(`Details: ${'x'.repeat(8300)} End`, 'Details: x+ End')).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      message: 'Maestro selector node value exceeds 8192 characters.',
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
  expect(matchesMaestroRegex('item', 'item')).toBe(true);
});

test('escaped brackets and braces match literal node text', () => {
  expect(matchesMaestroRegex('a(b', String.raw`a\(b`)).toBe(true);
  expect(matchesMaestroRegex('price {2}', String.raw`price \{2\}`)).toBe(true);
  expect(matchesMaestroRegex('price 22', String.raw`price {2}`)).toBe(false);
});

test('literal matches preserve text while regex-shaped matches still pass the guard', () => {
  expect(matchesMaestroRegex('  Save  now ', 'save now')).toBe(true);
  expect(matchesMaestroRegex('a'.repeat(257), 'a'.repeat(257))).toBe(true);
  expect(() => matchesMaestroRegex('a*a*', 'a*a*')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
  expect(matchesMaestroRegex('Item 22 [ready', 'Item 22 [ready')).toBe(true);
  expect(matchesMaestroRegex('Terms | Privacy', 'Terms | Privacy')).toBe(true);
  expect(() => matchesMaestroRegex('a'.repeat(256), 'a'.repeat(257))).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('reuses a parsed selector pattern across node values', () => {
  const parse = vi.spyOn(RegExpParser.prototype, 'parsePattern');
  try {
    expect(matchesMaestroRegex('memoized-123', 'memoized-[0-9]+')).toBe(true);
    expect(matchesMaestroRegex('memoized-abc', 'memoized-[0-9]+')).toBe(false);
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});

test('reports a parser failure through the typed selector reason', () => {
  const parse = vi.spyOn(RegExpParser.prototype, 'parsePattern').mockImplementationOnce(() => {
    throw new SyntaxError('unsupported parser syntax');
  });
  try {
    expect(() => matchesMaestroRegex('parser-error-123', 'parser-error-[0-9]+')).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
      }),
    );
  } finally {
    parse.mockRestore();
  }
});
