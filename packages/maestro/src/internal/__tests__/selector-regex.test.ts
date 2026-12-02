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
  expect(matchesMaestroRegex('aaab', '(a+)b')).toBe(true);
  expect(matchesMaestroRegex('aaabbb', '(a+)b+')).toBe(true);
  expect(matchesMaestroRegex('AB12', '[A-Z]+[0-9]+')).toBe(true);
  expect(matchesMaestroRegex('aa12', String.raw`a+\d+`)).toBe(true);
  expect(matchesMaestroRegex('ab12', String.raw`[a-z]+\d+`)).toBe(true);
  expect(matchesMaestroRegex('12kg', String.raw`\d+(kg|lb)`)).toBe(true);
  expect(matchesMaestroRegex('Status\nReady\nDetails', 'Ready')).toBe(true);
});

test.each([
  '(a+)+',
  '(a|aa)+',
  '(?:(?:a|aa))*',
  '(?:(?:a|ab)(?:c|bc))*',
  'a*a*',
  'a*b*a*',
  '(a*)(a*)b',
  '(?:aa)+a+b',
  'a{10001}',
  'a{10001,}',
  'a+(?:|a)a+b',
  'a+(?=a)a+b',
  'a+(?:a*)b',
  '(?:a+)a+b',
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

test('refuses a nullable separator before matching a maximum-length node value', () => {
  expect(() => matchesMaestroRegex(`${'a'.repeat(8191)}X`, 'a+(?:|a)a+b')).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('refuses overlapping grouped repetitions before a long node value runs', () => {
  const value = `${'a\n'.repeat(4096)}X`;
  expect(() => matchesMaestroRegex(value, '(a*)(a*)b')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('ordered wildcard literals retain Maestro full and multiline matching', () => {
  for (const [value, pattern, expected] of [
    ['xxaYYb', '.*a.*b', true],
    ['a\nZZ', '.*a.*b', false],
    ['a\nb', '.*a.*b', true],
    ['Order\nconfirmed', '.*Order.*confirmed.*', true],
    ['xYyZz', '.*x.*y.*z', true],
    ['Å\nβ', '.*å.*β', true],
    ['a\r\nb', '.*a.*b', true],
    ['a\u2028b', '.*a.*b', true],
    ['ababa', '.*aba', true],
    ['aababa', '.*a.*aba', true],
    ['a.b\nc', String.raw`.*a\.b.*c`, true],
    ['aX\nbYc', 'a.*b.*c', true],
    ['xaX\nbYc', 'a.*b.*c', false],
    ['a\nbX', '.*a.*b', false],
    ['a'.repeat(8192) + 'b', '.*a.*b', true],
    ['a'.repeat(8192) + 'X', '.*a.*b', false],
  ] as const) {
    expect(matchesMaestroRegex(value, pattern)).toBe(expected);
  }
});

test('ordered wildcard work exhaustion remains indeterminate', () => {
  const pattern = `.*${'a'.repeat(99)}b.*c`;
  expect(() => matchesMaestroRegex('a'.repeat(11_000), pattern)).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
  expect(() => matchesMaestroRegex('x'.repeat(1_000_001), 'a.*b.*c')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('extracts only patterns that are exact literals', () => {
  expect(literalFromMaestroRegex('checkout-submit')).toBe('checkout-submit');
  expect(literalFromMaestroRegex(String.raw`price\.usd`)).toBe('price.usd');
  expect(literalFromMaestroRegex(String.raw`item \d{2}`)).toBeUndefined();
  expect(literalFromMaestroRegex('item [ready')).toBe('item [ready');
  expect(literalFromMaestroRegex('a'.repeat(8193))).toBe('a'.repeat(8193));
  expect(literalFromMaestroRegex(`${'a'.repeat(8193)}*`)).toBeUndefined();
});

test('long device labels retain literal and bounded regex matches', () => {
  expect(matchesMaestroRegex('a'.repeat(8193), 'item')).toBe(false);
  expect(matchesMaestroRegex('a'.repeat(8193), 'a'.repeat(8193))).toBe(true);
  expect(matchesMaestroRegex(`Status\n${'A'.repeat(8193)}\nDetails`, 'a'.repeat(8193))).toBe(true);
  expect(matchesMaestroRegex(`Status\n${'A'.repeat(8192)}X\nDetails`, 'a'.repeat(8193))).toBe(
    false,
  );
  expect(matchesMaestroRegex(`Details: ${'x'.repeat(8300)} End`, 'Details: x+ End')).toBe(true);
  expect(matchesMaestroRegex('item', 'item')).toBe(true);
});

test('a long regex-shaped selector matches exact text without executing its regex', () => {
  const pattern = `Total: 12.5 ${'x'.repeat(300)}`;
  expect(matchesMaestroRegex(` total: 12.5 ${'x'.repeat(300)} `, pattern)).toBe(true);
  expect(() => matchesMaestroRegex(`${pattern} more`, pattern)).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
});

test('multiline regex matches whole values and individual lines without retrying every suffix', () => {
  expect(matchesMaestroRegex('start\nmiddle\nend', 'start.*end')).toBe(true);
  expect(matchesMaestroRegex('before\nReady\nafter', 'Ready')).toBe(true);
  expect(matchesMaestroRegex('before\nReady\nafter', '.*Ready.*')).toBe(true);
  expect(matchesMaestroRegex('prefix\nstart\nmiddle\nend\nsuffix', 'start.*end')).toBe(true);
  const wholeValuePastRestartBudget = `start${'\ndetails'.repeat(150)}\nend`;
  expect(wholeValuePastRestartBudget.length).toBe(1209);
  expect(matchesMaestroRegex(wholeValuePastRestartBudget, 'start.*end')).toBe(true);
  for (const pattern of ['.*Sign in.*', 'Sign.*', 'Item .', String.raw`Hello\s+World`]) {
    expect(matchesMaestroRegex('Welcome back\nPlease log in', pattern)).toBe(false);
  }
  expect(matchesMaestroRegex('x\nx', '[^x]+')).toBe(false);
  expect(matchesMaestroRegex('a\n'.repeat(192_000), 'a+Z')).toBe(false);
  expect(() => matchesMaestroRegex('a\n'.repeat(192_000), '.*Z')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('invalid regex syntax uses whole-value literal equality', () => {
  expect(matchesMaestroRegex('[', '[')).toBe(true);
  expect(matchesMaestroRegex('prefix\n[\nsuffix', '[')).toBe(false);
});

test('dense multiline values skip starts that cannot match the leading literal', () => {
  const entries = 'Log\n'.repeat(1_500);
  expect(matchesMaestroRegex(`${entries}order\nready`, 'Order.*ready')).toBe(true);
  expect(matchesMaestroRegex(`${entries}Log\nclosed`, 'Order.*ready')).toBe(false);
});

test('dense multiline values retain complete-line matches when span search exceeds its work limit', () => {
  const entries = `Log\n${'Order pending\n'.repeat(900)}`;
  expect(matchesMaestroRegex(`${entries}Order ready`, 'Order.*ready')).toBe(true);
  expect(() => matchesMaestroRegex(`${entries}Order\nready`, 'Order.*ready')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_indeterminate' }),
    }),
  );
});

test('CR and LF each provide a multiline anchor boundary', () => {
  expect(matchesMaestroRegex('one\r\ntwo', '^$')).toBe(true);
  expect(matchesMaestroRegex('one\rtwo', '^two$')).toBe(true);
  expect(matchesMaestroRegex('one\ntwo', '^two$')).toBe(true);
});

test('escaped brackets and braces match literal node text', () => {
  expect(matchesMaestroRegex('a(b', String.raw`a\(b`)).toBe(true);
  expect(matchesMaestroRegex('price {2}', String.raw`price \{2\}`)).toBe(true);
  expect(matchesMaestroRegex('price 22', String.raw`price {2}`)).toBe(false);
});

test('literal matches preserve text before safe regex-shaped patterns use regex semantics', () => {
  expect(matchesMaestroRegex('  Save  now ', 'save now')).toBe(true);
  expect(matchesMaestroRegex('a'.repeat(257), 'a'.repeat(257))).toBe(true);
  expect(() => matchesMaestroRegex('a*a*', 'a*a*')).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
  expect(matchesMaestroRegex('Item 22 [ready', 'Item 22 [ready')).toBe(true);
  expect(matchesMaestroRegex('Terms | Privacy', 'Terms | Privacy')).toBe(true);
  expect(matchesMaestroRegex('(a|b)', '(a|b)')).toBe(true);
  expect(matchesMaestroRegex('Terms ', 'Terms | Privacy')).toBe(true);
  expect(matchesMaestroRegex('a'.repeat(8193), 'a+')).toBe(true);
  expect(matchesMaestroRegex('a'.repeat(8193), 'a'.repeat(8193))).toBe(true);
  expect(matchesMaestroRegex('a'.repeat(256), 'a'.repeat(257))).toBe(false);
  expect(() => matchesMaestroRegex('a'.repeat(8193), `${'a'.repeat(8193)}*`)).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'maestro_selector_regex_unsafe' }),
    }),
  );
  expect(() => matchesMaestroRegex('a'.repeat(256), `(${`a`.repeat(255)})`)).toThrow(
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
