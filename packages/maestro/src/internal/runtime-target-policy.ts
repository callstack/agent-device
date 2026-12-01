import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotVisibility } from '@agent-device/contracts/snapshot';
import type { MaestroLeafSelector, MaestroRelationalSelectorFields } from './program-ir.ts';
import {
  createMaestroSelectorIndeterminateError,
  MAESTRO_SELECTOR_REGEX_REASONS,
  matchesMaestroRegex,
} from './selector-regex.ts';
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
      error.details?.reason === MAESTRO_SELECTOR_REGEX_REASONS.indeterminate.reason
    ) {
      return error;
    }
    throw error;
  }
}

function matchesMaestroVisibleText(node: SnapshotNode, query: string): boolean | AppError {
  const values = node.textClipped
    ? [node.contentDescription ?? (node.text === '' ? node.label : undefined), node.identifier]
    : [node.label, extractNodeText(node), node.identifier];
  let uncertain: AppError | undefined;
  for (const value of new Set(values)) {
    if (!value) continue;
    const result = tryMatchMaestroSelectorValue(value, query);
    if (result === true) return true;
    if (result instanceof AppError) uncertain ??= result;
  }
  if (node.textClipped) {
    // Validate the pattern even when the clipped prefix is the only available text.
    matchesMaestroRegex('', query, true);
    return uncertain ?? createMaestroSelectorIndeterminateError();
  }
  return uncertain ?? false;
}
