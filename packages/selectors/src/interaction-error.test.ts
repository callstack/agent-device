import { test } from 'vitest';
import assert from 'node:assert/strict';
import { coveredInteractionDetails } from './interaction-error.ts';

const scanCoveredNode = {
  ref: 'e2',
  interactionBlocked: 'covered' as const,
  coveredBy: {
    kind: 'dialog',
    label: 'Automation sheet',
    rect: { x: 0, y: 330, width: 390, height: 554 },
  },
};

const policyCoveredNode = {
  ref: 'e7',
  interactionBlocked: 'covered' as const,
};

test('coveredInteractionDetails names the cover the scan found and keys the refusal by reason', () => {
  assert.deepEqual(coveredInteractionDetails(scanCoveredNode), {
    reason: 'target_covered',
    hint: 'Covered by the dialog "Automation sheet" at (0, 330 390x554). Dismiss or close that element, scroll the target clear of it, or inspect with snapshot/screenshot before retrying.',
    ref: '@e2',
    interactionBlocked: 'covered',
    coveredBy: scanCoveredNode.coveredBy,
  });
});

test('coveredInteractionDetails carries no selector unless the refusal was selector-addressed', () => {
  assert.equal(coveredInteractionDetails(scanCoveredNode).selector, undefined);
  assert.equal(
    coveredInteractionDetails(scanCoveredNode, { selector: 'label=Save draft' }).selector,
    'label=Save draft',
  );
});

test('coveredInteractionDetails keeps the generic recovery for a policy-covered node', () => {
  // A backend-policy cover reports a boolean and names no culprit, so the detail omits `coveredBy`
  // rather than guessing one, and the hint stays the generic recovery.
  const details = coveredInteractionDetails(policyCoveredNode);
  assert.equal('coveredBy' in details, false);
  assert.equal(details.interactionBlocked, 'covered');
  assert.equal(
    details.hint,
    'Use a different visible target, scroll it clear of the overlay, or inspect with snapshot/screenshot before retrying.',
  );
});

test('coveredInteractionDetails never advertises the cover as an actionable ref', () => {
  const details = coveredInteractionDetails(scanCoveredNode);
  assert.equal(details.ref, '@e2');
  assert.deepEqual(Object.keys(details.coveredBy!), ['kind', 'label', 'rect']);
});

test('the hint rounds cover geometry and stays one line for an app-controlled label', () => {
  // The label is app-controlled text, so only the rendering is sanitized — the detail keeps it raw.
  const hint = String(
    coveredInteractionDetails({
      ref: 'e2',
      interactionBlocked: 'covered',
      coveredBy: {
        kind: 'tab-bar',
        label: '  Dismiss\n  "now"  ',
        rect: { x: 0.4, y: 760.2, width: 390.5, height: 84 },
      },
    }).hint,
  );
  assert.match(
    hint,
    /^Covered by the tab-bar "Dismiss now" at \(0, 760 391x84\)\. Dismiss or close/,
  );
  assert.doesNotMatch(hint, /\n/);
});

test('the hint falls back to the bare kind when the label sanitizes to nothing', () => {
  const hint = String(
    coveredInteractionDetails({
      ref: 'e2',
      interactionBlocked: 'covered',
      coveredBy: { kind: 'tab-bar', label: '""\n', rect: { x: 0, y: 760, width: 390, height: 84 } },
    }).hint,
  );
  assert.match(hint, /^Covered by the tab-bar at \(0, 760 390x84\)/);
});

test('the hint for a persistent bar suggests a visible target or inspection', () => {
  const bar = {
    kind: 'navigation-bar',
    rect: { x: 0, y: 0, width: 390, height: 96 },
    persistentBar: true,
  } as const;
  assert.equal(
    coveredInteractionDetails({ ref: 'e2', interactionBlocked: 'covered', coveredBy: bar }).hint,

    'Covered by the navigation-bar at (0, 0 390x96). Use a different visible target, or inspect with snapshot/screenshot before retrying.',
  );
});

test('the hint names a cover the capture published without a rect', () => {
  const hint = String(
    coveredInteractionDetails({
      ref: 'e2',
      interactionBlocked: 'covered',
      coveredBy: { kind: 'sheet' },
    }).hint,
  );
  assert.match(hint, /^Covered by the sheet\. Dismiss or close that element/);
});

// A pressable card whose decorative child carries its own identifier: the touch reaches the child,
// which lies inside the card (#5378). Dismissing or scrolling cannot move it, so the hint says what can.
const CARD = { x: 17, y: 488, width: 368, height: 120 };

test('a named cover inside the target gets the recovery for the target own content', () => {
  const details = coveredInteractionDetails({
    ref: 'e11',
    interactionBlocked: 'covered',
    rect: CARD,
    coveredBy: {
      kind: 'element',
      label: 'card-content',
      rect: { x: 33, y: 504, width: 336, height: 88 },
    },
  });
  assert.equal(
    details.hint,
    'Covered by the element "card-content" at (33, 504 336x88), which lies inside the target\'s own frame, so no dismissal or scroll moves it. If it is part of the target and carries an identifier of its own, give that identifier to the pressable element instead; if it is a control of its own, act on it. Inspect with snapshot/screenshot before retrying.',
  );
  assert.deepEqual(Object.keys(details.coveredBy!), ['kind', 'label', 'rect']);
});

test('a cover that reaches past the target, or has no name, keeps the dismissal hint', () => {
  const crossing = coveredInteractionDetails({
    ref: 'e11',
    interactionBlocked: 'covered',
    rect: CARD,
    coveredBy: { kind: 'element', label: 'banner', rect: { x: 0, y: 500, width: 402, height: 88 } },
  });
  assert.match(
    String(crossing.hint),
    /^Covered by the element "banner" at \(0, 500 402x88\)\. Dismiss or close/,
  );
  const unnamed = coveredInteractionDetails({
    ref: 'e11',
    interactionBlocked: 'covered',
    rect: CARD,
    coveredBy: { kind: 'element', rect: { x: 33, y: 504, width: 336, height: 88 } },
  });
  assert.match(
    String(unnamed.hint),
    /^Covered by the element at \(33, 504 336x88\)\. Dismiss or close/,
  );
});
