import fc from 'fast-check';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  formatSelectorChainExpression,
  selectorChainArb,
} from './__tests__/property-arbitraries.ts';
import { PROPERTY_RUNS } from '../snapshot-geometry.fixtures.ts';
import { isSelectorToken, parseSelectorChain, splitSelectorFromArgs } from './parse.ts';
import type { SelectorTerm } from './parse.ts';

function chainTerms(expression: string): SelectorTerm[][] {
  return parseSelectorChain(expression).selectors.map((selector) => selector.terms);
}

// Property, not another example: a selector value carries user text, so the
// grammar has to survive both quote characters, backslash runs, `||` and `=`
// inside a value, and whitespace-only values. Extend the hazard vocabulary in
// @agent-device/test-kit rather than pinning one more
// case here.
test('parsing a printed selector chain yields the terms it was printed from', () => {
  fc.assert(
    fc.property(selectorChainArb, ({ selectors, expression }) => {
      assert.deepEqual(chainTerms(expression), selectors);
    }),
    { numRuns: PROPERTY_RUNS },
  );
});

test('parse -> serialize -> parse is idempotent for every selector chain', () => {
  fc.assert(
    fc.property(selectorChainArb, ({ expression }) => {
      const terms = chainTerms(expression);
      const canonical = formatSelectorChainExpression(terms);
      assert.deepEqual(chainTerms(canonical), terms);
      assert.equal(formatSelectorChainExpression(chainTerms(canonical)), canonical);
    }),
    { numRuns: PROPERTY_RUNS },
  );
});

test('parseSelectorChain parses fallback and boolean terms', () => {
  const chain = parseSelectorChain('id=auth_continue || role=button label="Continue" visible=true');
  assert.equal(chain.selectors.length, 2);
  assert.equal(chain.selectors[0]!.terms[0]!.key, 'id');
  assert.equal(chain.selectors[1]!.terms[2]!.key, 'visible');
});

test('parseSelectorChain parses the checked boolean key in bare and key=value forms', () => {
  assert.deepEqual(chainTerms('role=switch checked')[0], [
    { key: 'role', value: 'switch' },
    { key: 'checked', value: true },
  ]);
  assert.deepEqual(chainTerms('checked=true')[0], [{ key: 'checked', value: true }]);
  assert.deepEqual(chainTerms('checked=false')[0], [{ key: 'checked', value: false }]);
  assert.throws(() => parseSelectorChain('checked=maybe'), /Invalid boolean value for checked/);
});

test('parseSelectorChain rejects unknown keys and malformed quotes', () => {
  assert.throws(() => parseSelectorChain('foo=bar'), /Unknown selector key/i);
  assert.throws(() => parseSelectorChain('label="unclosed'), /Unclosed quote/i);
  assert.throws(() => parseSelectorChain(''), /cannot be empty/i);
});

test('parseSelectorChain handles quoted values ending in escaped backslashes', () => {
  const chain = parseSelectorChain(String.raw`label="path\\" || id=auth_continue`);
  assert.equal(chain.selectors.length, 2);
  assert.equal(chain.selectors[0]!.terms[0]!.value, 'path\\');
});

test('parseSelectorChain decodes escaped selector string values', () => {
  const chain = parseSelectorChain(
    [
      String.raw`label="Switch\nMy Community"`,
      String.raw`value="A\tB\rC\bD\fE\/F"`,
      String.raw`id="item_\u0031\uD83D\uDE00"`,
      String.raw`text='It\'s OK'`,
    ].join(' '),
  );

  assert.equal(chain.selectors[0]!.terms[0]!.value, 'Switch\nMy Community');
  assert.equal(chain.selectors[0]!.terms[1]!.value, 'A\tB\rC\bD\fE/F');
  assert.equal(chain.selectors[0]!.terms[2]!.value, `item_1${String.fromCodePoint(0x1f600)}`);
  assert.equal(chain.selectors[0]!.terms[3]!.value, "It's OK");
});

test('parseSelectorChain preserves malformed and unknown selector string escapes', () => {
  const chain = parseSelectorChain(String.raw`label="bad\u12" value="keep\q"`);

  assert.equal(chain.selectors[0]!.terms[0]!.value, String.raw`bad\u12`);
  assert.equal(chain.selectors[0]!.terms[1]!.value, String.raw`keep\q`);
});

test('parseSelectorChain preserves literal escaped control sequences when double escaped', () => {
  const chain = parseSelectorChain(String.raw`label="foo\\nbar"`);

  assert.equal(chain.selectors[0]!.terms[0]!.value, String.raw`foo\nbar`);
});

test('isSelectorToken and splitSelectorFromArgs accept quoted multi-term selectors starting with bare boolean keys', () => {
  for (const expr of [
    'visible label="Allow"',
    'enabled role=button label="Continue"',
    'editable || label="Email"',
    'hittable label="Allow" || label="Allow While Using App"',
    'visible||label="Allow"',
    'visible enabled',
    'visible || enabled',
  ]) {
    assert.equal(isSelectorToken(expr), true, expr);
    assert.deepEqual(splitSelectorFromArgs([expr]), { selectorExpression: expr, rest: [] }, expr);
  }
});

test('isSelectorToken and splitSelectorFromArgs reject bare text with boolean words and unknown keys', () => {
  for (const expr of [
    'Click visible button',
    'visible email address',
    'button="Submit"',
    'visible button="Submit"',
    'editable ||',
    'Sign in || Log in',
  ]) {
    assert.equal(isSelectorToken(expr), false, expr);
    assert.equal(splitSelectorFromArgs([expr]), null, expr);
  }
});
