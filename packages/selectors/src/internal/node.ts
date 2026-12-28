import type { Platform, PublicPlatform } from '@agent-device/kernel/device';
import {
  legacySnapshotRoleSpelling,
  snapshotNodeKind,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import type { SnapshotProducerIdentity } from '@agent-device/contracts/snapshot-producers';
import {
  isFillableType,
  matchesSnapshotScope,
  normalizeType,
} from '@agent-device/contracts/snapshot';

export function isNodeVisible(node: SnapshotNode): boolean {
  if (node.hittable === true) return true;
  if (!node.rect) return false;
  return node.rect.width > 0 && node.rect.height > 0;
}

/**
 * False for a disabled node. Otherwise the node's published `editable` fact decides, and the
 * platform type decides only when the snapshot carries no such fact.
 */
export function isNodeEditable(node: SnapshotNode, platform: Platform | PublicPlatform): boolean {
  if (node.enabled === false) return false;
  return node.editable ?? isFillableType(node.type ?? '', platform);
}

/**
 * What the user typed into a field, from the XCTest runner or the Simulator AX bridge. They publish
 * `editable` and the placeholder, so typed text can be told from a hint. Other producers can report
 * a hint, a label fragment, a spin button or an unmarked secret as a field's value. Undefined for
 * any other node and for a secret, which XCTest can report as a plain text field with masked text.
 */
export function typedFieldText(
  node: SnapshotNode,
  source: { platform: Platform | PublicPlatform; producer?: SnapshotProducerIdentity },
): string | undefined {
  const { platform, producer } = source;
  if (platform !== 'ios') return undefined;
  if (producer !== 'apple-runner' && producer !== 'simulator-ax-bridge') return undefined;
  if (node.editable !== true || node.enabled === false) return undefined;
  const text = node.value?.trim();
  const showsHint = node.hintShowing ?? text === node.placeholder?.trim();
  if (!text || showsHint || node.password === true) return undefined;
  return /^[•●]+$/.test(text) ? undefined : text;
}

/**
 * The `wait text` match rule: the snapshot scope rule minus typed content. An editable node's
 * value is what the user typed, and Android also reports that text as the node's label, so an
 * editable node matches only by its identifier or by a label that is not its value. A field showing
 * its hint (the `hintShowing` fact, else a value equal to the placeholder) holds no typed text.
 * The Swift runner's native `findText` is pinned to the same table,
 * `contracts/fixtures/wait-text-policy.json`.
 */
export function matchesWaitText(
  node: SnapshotNode,
  text: string,
  platform: Platform | PublicPlatform,
): boolean {
  const showsHint = node.hintShowing ?? node.value === node.placeholder;
  if (!isNodeEditable(node, platform) || showsHint) {
    return matchesSnapshotScope(node, text);
  }
  const label = node.label === node.value ? undefined : node.label;
  return matchesSnapshotScope({ identifier: node.identifier, label }, text);
}

/**
 * Every `role=` spelling this node accepts, in ONE place (#3021, #3531): the canonical `kind`
 * first, then — during the deprecation window — the node's own historical spellings. The `role=`
 * selector term and the `find role=` locator both read this and nothing else, which is what keeps
 * the two, and `kind` itself, unable to disagree.
 *
 * The canonical spelling is the `kind` the capture published through `attachRefs` (kernel
 * `snapshotNodeKind`), so there is no second resolution of `kind` in this package. The window
 * holds two node-scoped spellings, both owned by kernel/contracts and never copied here:
 * - the released type-only kind (`legacySnapshotRoleSpelling`), so `role=text` keeps matching a
 *   text node now resolved as a heading and `role=button` keeps matching a native tab;
 * - `normalizeType`, the SAME function `buildSelectorChainForNode` uses to RECORD `role=` chains,
 *   so the window cannot drift from what recorded scripts carry.
 * Neither is a kind→leaves table: `role=linearlayout` must not start matching a `FrameLayout` row
 * because the coarse `group` kind names both, and `role=securetextfield` must not match every
 * text field.
 *
 * Closing the window means deleting the historical entries, and only once
 * `buildSelectorChainForNode` stops recording leaf spellings into chains — freshly recorded
 * scripts replay against the window.
 */
export function roleSpellingsOfNode(node: SnapshotNode): readonly string[] {
  const type = node.type ?? 'Element';
  return [
    ...new Set([snapshotNodeKind(node), legacySnapshotRoleSpelling(type), normalizeType(type)]),
  ].filter(Boolean);
}
