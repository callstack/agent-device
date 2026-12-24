import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { test } from 'vitest';

import { SNAPSHOT_EXPRESSION, type SnapshotCapture } from './snapshot.ts';

function evaluateOnPage(visualViewport: Record<string, number> | undefined) {
  const page = {
    window: { visualViewport },
    document: { activeElement: null, body: null, title: 'Example' },
    innerWidth: 1280,
    innerHeight: 720,
  };
  return runInNewContext(SNAPSHOT_EXPRESSION, page) as SnapshotCapture;
}

const element = (
  tagName: string,
  attributes: Record<string, string> = {},
  state: Record<string, unknown> = {},
) => ({
  tagName,
  children: [],
  childNodes: [],
  getBoundingClientRect: () => ({
    left: 0,
    top: 0,
    right: 100,
    bottom: 40,
    width: 100,
    height: 40,
  }),
  getAttribute: (name: string) => attributes[name] ?? null,
  contains: () => false,
  ...state,
});

function captureElements(
  children: ReturnType<typeof element>[],
  hit: ReturnType<typeof element> | null = null,
): SnapshotCapture {
  return runInNewContext(SNAPSHOT_EXPRESSION, {
    window: {},
    document: { body: { ...element('BODY'), children }, elementFromPoint: () => hit },
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible' }),
    innerWidth: 1280,
    innerHeight: 720,
  });
}

test('the page reports its layout viewport and its visual viewport scale', () => {
  const capture = evaluateOnPage({ scale: 1.5, offsetLeft: 0, offsetTop: 0 });

  assert.deepEqual(
    { viewport: { ...capture.viewport }, pageScale: capture.pageScale },
    { viewport: { width: 1280, height: 720 }, pageScale: 1.5 },
  );
});

test('a panned visual viewport reports no page scale', () => {
  assert.equal(evaluateOnPage({ scale: 2, offsetLeft: 40, offsetTop: 0 }).pageScale, null);
  assert.equal(evaluateOnPage({ scale: 2, offsetLeft: 0, offsetTop: 30 }).pageScale, null);
});

test('a browser without visualViewport reports no page scale', () => {
  assert.equal(evaluateOnPage(undefined).pageScale, null);
});

test('the TV walk links a later hit by element identity even when two inputs look identical', () => {
  const hit = element('INPUT');
  const capture = captureElements([element('BUTTON'), element('INPUT'), hit], hit);
  const cover = capture.covers[0];
  assert.ok(cover && cover !== true);
  assert.equal(cover.index, 2);
  assert.equal(cover.type, 'input');
  assert.equal(capture.covers[2], undefined);
});

test('a native checkbox or radio reports its own checked state', () => {
  const checkbox = { type: 'checkbox' };
  const capture = captureElements([
    element('INPUT', checkbox, { checked: true }),
    element('INPUT', checkbox, { checked: false }),
    element('INPUT', checkbox, { checked: false, indeterminate: true }),
    element('INPUT', { ...checkbox, 'aria-checked': 'true' }, { checked: false }),
    element('INPUT', { type: 'radio' }, { checked: true }),
    element('INPUT', { type: 'radio' }, { checked: false }),
  ]);

  assert.deepEqual(
    Array.from(capture.nodes, (node) => node.checked),
    [true, false, 'mixed', false, true, false],
  );
});

test('an ARIA control reports each aria-checked state, and other elements report none', () => {
  const capture = captureElements([
    element('DIV', { role: 'checkbox', 'aria-checked': 'true' }),
    element('DIV', { role: 'checkbox', 'aria-checked': 'false' }),
    element('DIV', { role: 'checkbox', 'aria-checked': 'mixed' }),
    element('DIV', { role: 'radio', 'aria-checked': 'mixed' }),
    element('DIV', { role: 'menuitemradio', 'aria-checked': 'mixed' }),
    element('DIV', { role: 'switch', 'aria-checked': 'mixed' }),
    element('DIV', { role: 'checkbox' }),
    element('INPUT', {}, { checked: false }),
    element('BUTTON'),
  ]);

  assert.deepEqual(
    Array.from(capture.nodes, (node) => node.checked),
    [true, false, 'mixed', false, false, false, undefined, undefined, undefined],
  );
});

test('a native option reports its own selected state', () => {
  const capture = captureElements([
    element('OPTION', { role: 'option' }, { selected: true }),
    element('OPTION', { role: 'option' }, { selected: false }),
    element('DIV', { role: 'option', 'aria-selected': 'true' }),
    element('DIV', { role: 'option', 'aria-selected': 'false' }),
  ]);

  assert.deepEqual(
    Array.from(capture.nodes, (node) => node.selected),
    [true, undefined, true, undefined],
  );
});
