import type { AgentBrowserBatchEntry } from './agent-browser-pointer.ts';
import { readProperty, readStringProperty } from './json-utils.ts';

/**
 * A batch starts a process, which costs more than 100 reads. One process must also end inside
 * `AGENT_BROWSER_TIMEOUT_MS` (30 s): 2,000 reads took 3.3 s with the CPU slowed down 6 times.
 */
const MAX_READS_PER_BATCH = 2000;

/** A box capture above this size starts with a batch of this size, which also runs the probe. */
const PROBING_BATCH_REFS = 200;

/** What one batch reads: one property per ref, then one data-testid per ref, then the probe. */
type RefBatch = { refs: readonly string[]; testIds: boolean; probe: boolean };

export function planRefBatch(
  pending: readonly string[],
  testIds: 'unknown' | 'possible' | 'none',
): RefBatch {
  const probe = testIds === 'unknown' && pending.length > PROBING_BATCH_REFS;
  const readsPerRef = testIds === 'none' ? 1 : 2;
  const size = probe ? PROBING_BATCH_REFS : MAX_READS_PER_BATCH / readsPerRef;
  return { refs: pending.slice(0, size), testIds: testIds !== 'none', probe };
}

export function refBatchCommands(batch: RefBatch, property: 'box' | 'styles'): string[][] {
  const selectors = batch.refs.map(browserRefSelector);
  return [
    ...selectors.map((selector) => ['get', property, selector]),
    ...(batch.testIds ? selectors.map((selector) => ['get', 'attr', selector, 'data-testid']) : []),
    ...(batch.probe ? [['eval', TEST_ID_PROBE_SCRIPT]] : []),
  ];
}

/** Pairs the entries of {@link refBatchCommands} with the refs they answer for. */
export function readRefBatch(
  batch: RefBatch,
  entries: readonly AgentBrowserBatchEntry[],
): { reads: { ref: string; result: unknown; testId?: string }[]; testIds: 'possible' | 'none' } {
  const count = batch.refs.length;
  const noTestIds = batch.probe
    ? readProperty(entryResult(entries.at(-1)), 'result') === false
    : !batch.testIds;
  return {
    reads: batch.refs.map((ref, index) => ({
      ref,
      result: entryResult(entries[index]),
      testId: batch.testIds
        ? readStringProperty(entryResult(entries[count + index]), 'value')
        : undefined,
    })),
    testIds: noTestIds ? 'none' : 'possible',
  };
}

function entryResult(entry: AgentBrowserBatchEntry | undefined): unknown {
  return entry?.success ? entry.result : undefined;
}

export function browserRefSelector(ref: string): string {
  return ref.startsWith('@') ? ref : `@${ref}`;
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
