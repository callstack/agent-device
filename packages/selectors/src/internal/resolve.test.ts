import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseSelectorChain } from './parse.ts';
import {
  listSelectorChainMatches,
  resolveSelectorChain,
  resolveSelectorChainDomain,
} from './resolve.ts';
import {
  SELECTOR_RESOLUTION_POLICIES,
  type SelectorResolutionPolicy,
} from './resolution-policy.ts';
import { resolveSelectorChainWithPolicy } from './resolve-with-policy.ts';
import { loginFormNodes } from './__tests__/login-form-nodes.ts';

test('resolveSelectorChain resolves unique match', () => {
  const chain = parseSelectorChain('id=login_email');
  const resolved = resolveSelectorChain(loginFormNodes, chain, {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  assert.ok(resolved);
  assert.equal(resolved.node.ref, 'e1');
});

test('resolveSelectorChain falls back when first selector is ambiguous', () => {
  const chain = parseSelectorChain('label="Continue" || id=auth_continue');
  const resolved = resolveSelectorChain(loginFormNodes, chain, {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  assert.ok(resolved);
  assert.equal(resolved.selectorIndex, 1);
  assert.equal(resolved.node.ref, 'e2');
});

test('resolveSelectorChain keeps strict ambiguity behavior by default', () => {
  const chain = parseSelectorChain('label="Continue"');
  const resolved = resolveSelectorChain(loginFormNodes, chain, {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  assert.equal(resolved, null);
});

test("resolveSelectorChainDomain reports the winning alternative's matched nodes", () => {
  const chain = parseSelectorChain('label="Continue" || id=auth_continue');
  const domain = resolveSelectorChainDomain(loginFormNodes, chain, {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  // The winner comes from the SECOND alternative, so its domain must be that
  // alternative's single match — not the first alternative's two "Continue"s.
  assert.equal(domain.resolution?.selectorIndex, 1);
  assert.deepEqual(
    domain.matchedNodes.map((node) => node.ref),
    ['e2'],
  );
});

test('resolveSelectorChainDomain also reports the first alternative that matched anything, from the SAME pass (#1970)', () => {
  const chain = parseSelectorChain('label="Continue" || id=auth_continue');
  const domain = resolveSelectorChainDomain(loginFormNodes, chain, {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  // `firstMatch` names the FIRST alternative that matched anything (index 0,
  // both "Continue"s) even though `resolution`/`matchedNodes` name the winning
  // SECOND alternative — a caller whose contract is "the first thing that
  // matched" (resolveSelectorChainWithPolicy's disambiguate/fail-closed rows,
  // #1970) reads this instead of re-scanning the tree with
  // listSelectorChainMatches to get the same set.
  assert.equal(domain.resolution?.selectorIndex, 1);
  assert.equal(domain.firstMatch?.selectorIndex, 0);
  assert.deepEqual(
    domain.firstMatch?.matchedNodes.map((node) => node.ref),
    ['e2', 'e3'],
  );
});

test('resolveSelectorChainDomain reports the first matching alternative when nothing resolves', () => {
  const domain = resolveSelectorChainDomain(
    loginFormNodes,
    parseSelectorChain('label="Continue"'),
    {
      platform: 'ios',
      requireRect: true,
      requireUnique: true,
    },
  );
  assert.equal(domain.resolution, null);
  assert.deepEqual(
    domain.matchedNodes.map((node) => node.ref),
    ['e2', 'e3'],
  );

  const missing = resolveSelectorChainDomain(loginFormNodes, parseSelectorChain('id=absent'), {
    platform: 'ios',
    requireRect: true,
    requireUnique: true,
  });
  assert.deepEqual(missing, { resolution: null, matchedNodes: [], firstMatch: null });
});

test('listSelectorChainMatches lists every match from the first matching selector', () => {
  const chain = parseSelectorChain('label="Continue" || id=auth_continue');
  const match = listSelectorChainMatches(loginFormNodes, chain, {
    platform: 'ios',
  });
  assert.ok(match);
  assert.equal(match.selectorIndex, 0);
  assert.equal(match.matchedNodes.length, 2);
});

test('ambiguous reads skip geometry while disambiguation still ranks candidates', () => {
  let rectReads = 0;
  const nodes = loginFormNodes.slice(1).map((node, depth) => ({
    ...node,
    depth,
    get rect() {
      rectReads += 1;
      return node.rect;
    },
  }));
  const chain = parseSelectorChain('role=button');
  const options = { platform: 'ios' } as const;
  const resolve = (policy: SelectorResolutionPolicy) =>
    resolveSelectorChainWithPolicy(nodes, chain, policy, options);

  const unique = resolve(SELECTOR_RESOLUTION_POLICIES.readUnique);
  assert.equal(unique.kind, 'ambiguous');
  assert.deepEqual(unique.matchedNodes, nodes);
  const text = resolve(SELECTOR_RESOLUTION_POLICIES.readText);
  assert.equal(text.kind, 'resolved');
  assert.equal(text.resolution.node, nodes[0]);
  const second = nodes[1];
  assert.ok(second);
  second.label = 'Cancel';
  assert.equal(resolve(SELECTOR_RESOLUTION_POLICIES.readText).kind, 'ambiguous');
  assert.equal(rectReads, 0);

  const ranked = resolve({ ambiguity: 'disambiguate', requireRect: true });
  assert.equal(ranked.kind, 'resolved');
  assert.equal(ranked.resolution.node, second);
  assert.equal(ranked.resolution.disambiguation?.tiebreak, 'deepest');
  assert.ok(rectReads > 0);
});
