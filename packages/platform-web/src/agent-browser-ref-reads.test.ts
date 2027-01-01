import assert from 'node:assert/strict';
import { test } from 'vitest';
import { TEST_ID_PROBE_SCRIPT } from './agent-browser-ref-reads.ts';

// A fake DOM proves the script's decisions only, not what the browser exposes.

type FakeElement = { localName: string; shadowRoot?: FakeRoot; contentDocument?: FakeRoot | null };
type FakeRoot = ReturnType<typeof root>;

function root(elements: FakeElement[], hasTestId = false) {
  return {
    querySelector: (selector: string) =>
      hasTestId && selector === '[data-testid]' ? { localName: 'button' } : null,
    querySelectorAll: () => elements,
  };
}

const button = { localName: 'button' };
const tagged = root([button], true);
const plain = root([button]);

for (const { page, document, mayHaveTestIds } of [
  { page: 'no test id', document: plain, mayHaveTestIds: false },
  { page: 'a test id', document: tagged, mayHaveTestIds: true },
  {
    page: 'a test id in an open shadow root',
    document: root([{ localName: 'div', shadowRoot: tagged }]),
    mayHaveTestIds: true,
  },
  {
    page: 'an open shadow root without a test id',
    document: root([{ localName: 'x-box', shadowRoot: plain }]),
    mayHaveTestIds: false,
  },
  {
    page: 'a custom element with no open shadow root',
    document: root([{ localName: 'x-box' }]),
    mayHaveTestIds: true,
  },
  {
    page: 'a test id in a frame inside a shadow root',
    document: root([
      {
        localName: 'div',
        shadowRoot: root([{ localName: 'iframe', contentDocument: tagged }]),
      },
    ]),
    mayHaveTestIds: true,
  },
  {
    page: 'a frame without a test id',
    document: root([{ localName: 'iframe', contentDocument: plain }]),
    mayHaveTestIds: false,
  },
  {
    page: 'a frame that cannot be read',
    document: root([{ localName: 'iframe', contentDocument: null }]),
    mayHaveTestIds: true,
  },
]) {
  test(`test id probe answers ${mayHaveTestIds} for a page with ${page}`, () => {
    const run = new Function('document', `return ${TEST_ID_PROBE_SCRIPT}`);
    assert.equal(run(document), mayHaveTestIds);
  });
}
