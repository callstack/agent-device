import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotVisibility } from '@agent-device/contracts/snapshot';
import type { MaestroLeafSelector, MaestroRelationalSelectorFields } from './program-ir.ts';
import { matchesMaestroRegex, requiresExactMaestroRegexMatch } from './selector-regex.ts';
import { extractNodeText } from './shared.ts';
import { isMaestroNodeVisible } from './snapshot-policy.ts';

export type MaestroFlatSelector = MaestroLeafSelector & {
  [Key in keyof MaestroRelationalSelectorFields]?: never;
};

export type MaestroRuntimePlatform = 'ios' | 'android';

/**
 * Match the source-preserving selector IR directly. In particular, this does
 * not lower the selector to the legacy `key=value` expression grammar.
 *
 * Maestro intersects every authored selector field. String values are
 * full-match regular expressions. Text is the visible-text form used by
 * scalar selectors, so it checks label, readable node text, and identifier
 * values; `label` itself is command metadata, never a selector field. Enabled
 * and selected are independent state constraints.
 */
export function matchesMaestroTypedSelector(
  node: SnapshotNode,
  selector: MaestroFlatSelector,
): boolean {
  const textTerms = [
    selector.id === undefined
      ? undefined
      : tryMatchMaestroSelectorValue(node.identifier, selector.id),
    selector.text === undefined ? undefined : matchesMaestroVisibleText(node, selector.text),
  ].filter((matched): matched is boolean | AppError => matched !== undefined);
  if (textTerms.length === 0 && selector.enabled === undefined && selector.selected === undefined) {
    return false;
  }
  if (textTerms.includes(false)) return false;

  if (selector.enabled !== undefined && Boolean(node.enabled !== false) !== selector.enabled) {
    return false;
  }
  if (selector.selected !== undefined && Boolean(node.selected === true) !== selector.selected) {
    return false;
  }
  const uncertain = textTerms.find((term): term is AppError => term instanceof AppError);
  if (uncertain) throw uncertain;
  return true;
}

export function assertLongMaestroSelectorsHaveExactCandidates(
  nodes: readonly SnapshotNode[],
  selector: MaestroFlatSelector,
): void {
  const { id, text } = selector;
  const longPattern = [id, text].find(
    (pattern) => pattern !== undefined && requiresExactMaestroRegexMatch(pattern),
  );
  if (!longPattern) return;
  const exactCandidate = nodes.some((node) => {
    try {
      return matchesMaestroTypedSelector(node, selector);
    } catch (error) {
      if (
        error instanceof AppError &&
        error.details?.reason === 'maestro_selector_regex_indeterminate'
      )
        return false;
      throw error;
    }
  });
  if (!exactCandidate) matchesMaestroRegex('', longPattern);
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

function tryMatchMaestroSelectorValue(
  value: string | undefined,
  query: string,
): boolean | AppError {
  try {
    return matchesMaestroRegex(value ?? '', query, true);
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === 'maestro_selector_regex_indeterminate'
    ) {
      return error;
    }
    throw error;
  }
}

function visibleTextValues(node: SnapshotNode): string[] {
  return [node.label, extractNodeText(node), node.identifier].filter((value): value is string =>
    Boolean(value),
  );
}

function matchesMaestroVisibleText(node: SnapshotNode, query: string): boolean | AppError {
  let uncertain: AppError | undefined;
  for (const value of visibleTextValues(node)) {
    const result = tryMatchMaestroSelectorValue(value, query);
    if (result === true) return true;
    if (result instanceof AppError) uncertain ??= result;
  }
  return uncertain ?? false;
}
