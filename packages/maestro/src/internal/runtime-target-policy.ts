import type { MaestroLeafSelector, MaestroRelationalSelectorFields } from './program-ir.ts';

export type MaestroFlatSelector = MaestroLeafSelector & {
  [Key in keyof MaestroRelationalSelectorFields]?: never;
};
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotVisibility } from '@agent-device/contracts/snapshot';
import { compileMaestroRegex, type MaestroTextMatcher } from './selector-regex.ts';
import { normalizeText } from './shared.ts';
import { isMaestroNodeVisible } from './snapshot-policy.ts';

export type MaestroRuntimePlatform = 'ios' | 'android';

export type MaestroSelectorMatcher = Omit<MaestroFlatSelector, 'id' | 'text'> & {
  id: MaestroTextMatcher | undefined;
  text: MaestroTextMatcher | undefined;
};

/** Compiles selector values once before a snapshot scan. */
export function compileMaestroSelector(selector: MaestroFlatSelector): MaestroSelectorMatcher {
  return {
    ...selector,
    id: selector.id === undefined ? undefined : compileMaestroSelectorValue(selector.id),
    text: selector.text === undefined ? undefined : compileMaestroSelectorValue(selector.text),
  };
}

/**
 * Match the source-preserving selector IR directly. In particular, this does
 * not lower the selector to the legacy `key=value` expression grammar.
 *
 * Maestro intersects every authored selector field. String values are
 * full-match regular expressions. Text is the visible-text form used by
 * scalar selectors, so it checks label, accessibility value, and identifier
 * values; `label` itself is command metadata, never a selector field. Enabled
 * and selected are independent state constraints.
 */
export function matchesMaestroTypedSelector(
  node: SnapshotNode,
  selector: MaestroSelectorMatcher,
): boolean {
  const textTerms = [
    selector.id === undefined ? undefined : matchesMaestroIdentifier(node, selector.id),
    selector.text === undefined ? undefined : matchesMaestroVisibleText(node, selector.text),
  ].filter((matched): matched is boolean => matched !== undefined);
  if (textTerms.length === 0 && selector.enabled === undefined && selector.selected === undefined) {
    return false;
  }
  if (textTerms.some((matched) => !matched)) return false;

  if (selector.enabled !== undefined && Boolean(node.enabled !== false) !== selector.enabled) {
    return false;
  }
  if (selector.selected !== undefined && Boolean(node.selected === true) !== selector.selected) {
    return false;
  }
  return true;
}

export function filterVisibleMaestroMatches(params: {
  visibility: SnapshotVisibility;
  matches: SnapshotNode[];
  platform: MaestroRuntimePlatform;
}): SnapshotNode[] {
  return params.matches.filter((node) =>
    isMaestroNodeVisible(node, params.visibility, params.platform),
  );
}

function compileMaestroSelectorValue(query: string): MaestroTextMatcher {
  const normalizedQuery = normalizeText(query);
  const matchesRegex = compileMaestroRegex(query);
  return (value) => normalizeText(value) === normalizedQuery || matchesRegex(value);
}

function matchesMaestroIdentifier(node: SnapshotNode, matches: MaestroTextMatcher): boolean {
  const identifier = node.identifier?.trim();
  return identifier ? matches(identifier) : false;
}

function matchesMaestroVisibleText(node: SnapshotNode, matches: MaestroTextMatcher): boolean {
  return [node.label, node.value, node.identifier]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .some(matches);
}
