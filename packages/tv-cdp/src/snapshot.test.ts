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
  const element = (tagName: string) => ({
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
    getAttribute: () => null,
    contains: () => false,
  });
  const hit = element('INPUT');
  const body = { ...element('BODY'), children: [element('BUTTON'), element('INPUT'), hit] };
  const page = {
    window: {},
    document: { body, elementFromPoint: () => hit },
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible' }),
    innerWidth: 1280,
    innerHeight: 720,
  };
  const capture: SnapshotCapture = runInNewContext(SNAPSHOT_EXPRESSION, page);
  const cover = capture.covers[0];
  assert.ok(cover && cover !== true);
  assert.equal(cover.index, 2);
  assert.equal(cover.type, 'input');
  assert.equal(capture.covers[2], undefined);
});
