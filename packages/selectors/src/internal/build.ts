import { uniqueStrings } from '@agent-device/kernel/collections';
import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { isNodeVisible } from './node.ts';
import { tryParseSelectorChain } from './parse.ts';
import { extractNodeText, normalizeType } from '@agent-device/contracts/snapshot';
import { demoteNonUniqueLocalIdentity } from '@agent-device/ad-script';

export function buildSelectorChainForNode(
  node: SnapshotNode,
  _platform: Platform | PublicPlatform,
  options: { action?: 'click' | 'fill' | 'get'; nodes?: readonly SnapshotNode[] } = {},
): string[] {
  const chain: string[] = [];
  const role = normalizeType(node.type ?? '');
  const id = selectableId(node, options.nodes);
  const label = normalizeSelectorText(node.label);
  const value = normalizeSelectorText(node.value);
  const text = normalizeSelectorText(extractNodeText(node));
  const requireEditable = options.action === 'fill';

  if (id) {
    chain.push(`id=${quoteSelectorValue(id)}`);
  }
  if (role && label) {
    chain.push(
      requireEditable
        ? `role=${quoteSelectorValue(role)} label=${quoteSelectorValue(label)} editable=true`
        : `role=${quoteSelectorValue(role)} label=${quoteSelectorValue(label)}`,
    );
  }
  if (label) {
    chain.push(
      requireEditable
        ? `label=${quoteSelectorValue(label)} editable=true`
        : `label=${quoteSelectorValue(label)}`,
    );
  }
  if (value) {
    chain.push(
      requireEditable
        ? `value=${quoteSelectorValue(value)} editable=true`
        : `value=${quoteSelectorValue(value)}`,
    );
  }
  if (text && text !== label && text !== value) {
    chain.push(
      requireEditable
        ? `text=${quoteSelectorValue(text)} editable=true`
        : `text=${quoteSelectorValue(text)}`,
    );
  }
  if (role && requireEditable && !chain.some((entry) => entry.includes('editable=true'))) {
    chain.push(`role=${quoteSelectorValue(role)} editable=true`);
  }

  const deduped = uniqueStrings(chain);
  if (deduped.length === 0 && role) {
    deduped.push(
      requireEditable
        ? `role=${quoteSelectorValue(role)} editable=true`
        : `role=${quoteSelectorValue(role)}`,
    );
  }
  if (deduped.length === 0) {
    const visible = isNodeVisible(node);
    if (visible) deduped.push('visible=true');
  }
  return deduped;
}

/**
 * The selector expression a recorded step writes for a chain from
 * `buildSelectorChainForNode`. A leading id passed `selectableId`'s
 * record-time uniqueness check, so it is the whole expression: a fallback
 * after it could only re-bind a node without that id, which `target-v1`
 * verification refuses. Any other chain keeps its ` || ` alternatives.
 */
export function recordedSelectorExpression(chain: readonly string[]): string | undefined {
  const [first] = chain;
  if (first === undefined) return undefined;
  const leading = tryParseSelectorChain(first)?.selectors;
  const isLoneId =
    leading?.length === 1 && leading[0]?.terms.length === 1 && leading[0].terms[0]?.key === 'id';
  return isLoneId ? first : chain.join(' || ');
}

/** Use the same uniqueness decision as target-v1, but emit the full, uncapped ID. */
function selectableId(
  node: SnapshotNode,
  nodes: readonly SnapshotNode[] | undefined,
): string | null {
  const id = normalizeSelectorText(node.identifier);
  if (!id || !nodes) return id;
  return demoteNonUniqueLocalIdentity(node, nodes).id === undefined ? null : id;
}

function quoteSelectorValue(value: string): string {
  return JSON.stringify(value);
}

/** Trim, then treat an all-whitespace/empty string as absent. Shared with #1280's press-retarget identity-empty check so it matches this chain builder's value/text normalization exactly. */
export function normalizeSelectorText(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed;
}
