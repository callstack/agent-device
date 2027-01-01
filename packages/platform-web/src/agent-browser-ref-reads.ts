import { readProperty } from './json-utils.ts';

/** Every property read comes first, so entry `index + selectors.length` is that ref's data-testid. */
export function buildRefReads(
  selectors: readonly string[],
  property: 'box' | 'styles',
  readTestIds: boolean,
): string[][] {
  const reads = selectors.map((selector) => ['get', property, selector]);
  if (!readTestIds) return reads;
  return [...reads, ...selectors.map((selector) => ['get', 'attr', selector, 'data-testid'])];
}

/**
 * Answers `false` only when the script could look everywhere and found no `data-testid`. A frame it
 * cannot enter, or a custom element that may hold a closed shadow root, answers `true`.
 */
export const TEST_ID_PROBE_SCRIPT = `(() => {
  const roots = [document];
  for (const root of roots) {
    if (root.querySelector('[data-testid]')) return true;
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      else if (element.localName.includes('-')) return true;
      if ('contentDocument' in element) {
        if (!element.contentDocument) return true;
        roots.push(element.contentDocument);
      }
    }
  }
  return false;
})()`;

export function pageMayHaveTestIds(evalResult: unknown): boolean {
  return readProperty(evalResult, 'result') !== false;
}
