import { isSystemScrollIndicatorLabel } from '@agent-device/kernel/scroll-indicator';
import { isScrollIndicatorNode } from '@agent-device/contracts/snapshot';
import { formatRole } from '@agent-device/kernel/snapshot';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { ElementMatchCandidateDetails } from '@agent-device/kernel/errors';
import {
  buildTextPreview,
  describeTextSurface,
  trimText,
} from './snapshot-presentation/text-surface.ts';

// `formatRole` is owned by kernel now (`attachRefs` publishes its answer as every node's `kind`,
// #2656); re-exported here so this module's existing callers are unaffected.
export { formatRole };

type SnapshotDisplayLine = {
  node: SnapshotNode;
  depth: number;
  type: string;
  text: string;
};

type SnapshotLineFormatOptions = {
  summarizeTextSurfaces?: boolean;
};

export function buildSnapshotDisplayLines(
  nodes: SnapshotNode[],
  options: SnapshotLineFormatOptions = {},
): SnapshotDisplayLine[] {
  const visibleDepths: number[] = [];
  const lines: SnapshotDisplayLine[] = [];
  for (const node of nodes) {
    const depth = node.depth ?? 0;
    const label = node.label?.trim() || node.value?.trim() || node.identifier?.trim() || '';
    const type = formatRole(node.type ?? 'Element');
    const hasInheritedLabel = node.inheritsLabel === true || node.inheritsIdentifier === true;
    if (type === 'group' && !label && !hasInheritedLabel) {
      continue;
    }
    while (visibleDepths.length > 0 && depth <= visibleDepths.at(-1)!) {
      visibleDepths.pop();
    }
    const adjustedDepth = visibleDepths.length;
    visibleDepths.push(depth);
    lines.push({
      node,
      depth: adjustedDepth,
      type,
      text: formatSnapshotLine(node, adjustedDepth, false, type, options),
    });
  }
  return lines;
}

export function formatSnapshotLine(
  node: SnapshotNode,
  depth: number,
  hiddenGroup: boolean,
  normalizedType?: string,
  options: SnapshotLineFormatOptions = {},
): string {
  const type = normalizedType ?? formatRole(node.type ?? 'Element');
  const textSurface = describeTextSurface(node, type);
  const label = resolveDisplayLabel(node, type, options, textSurface);
  const indent = '  '.repeat(depth);
  const ref = node.ref ? `@${node.ref}` : '';
  const metadata = buildLineMetadata(node, type, options, textSurface);
  if (!label && (node.inheritsLabel === true || node.inheritsIdentifier === true)) {
    metadata.push('same label as parent');
  }
  const metadataText = metadata.map((entry) => ` [${entry}]`).join('');
  const textPart = label ? ` "${label}"` : '';
  const actionsText = formatCustomActions(node);
  if (hiddenGroup) {
    return `${indent}${ref} [${type}]${metadataText}${actionsText}`.trimEnd();
  }
  return `${indent}${ref} [${type}]${textPart}${metadataText}${actionsText}`.trimEnd();
}

/**
 * The `matches`/`candidates` pair every `AMBIGUOUS_MATCH` producer owes the
 * surfaces: the true total, plus the first ELEMENT_MATCH_CANDIDATE_LIMIT nodes
 * rendered as snapshot lines so a printed candidate reads exactly like its row
 * in `snapshot -i` (#1597). Owned beside {@link formatSnapshotLine} because the
 * cap, the renderer, and this pairing are one contract — the acting refusal,
 * the find refusal, and the strict-read door all build their disclosure here
 * instead of restating the slice-and-render. The cap is module-local by
 * design: this entry surface stays implementation-lazy (ADR 0019), and the
 * surfaces' "+N more" marker is computed from `matches - candidates.length`,
 * never from the constant, so one declaration here is the whole single source.
 */
const ELEMENT_MATCH_CANDIDATE_LIMIT = 5;

export function elementMatchCandidateDetails(
  matchedNodes: readonly SnapshotNode[],
): ElementMatchCandidateDetails {
  return {
    matches: matchedNodes.length,
    candidates: matchedNodes
      .slice(0, ELEMENT_MATCH_CANDIDATE_LIMIT)
      .map((candidate) => formatSnapshotLine(candidate, 0, false)),
  };
}

// Candidate lines leave this renderer bare; the surfaces that print them pin
// them at render time from the issuing response's `refsGeneration`. That pin
// grammar lives with its only consumer (the CLI error renderer), not beside
// the renderer, so the command-output entry closure stays free of this module.

/**
 * Accessibility custom actions render as a named list rather than bracketed
 * metadata: they are the element's hidden affordances, and an agent reading the
 * line needs the exact names it would have to match. Names only — activation
 * points and identifiers are not actionable through any API we have.
 */
function formatCustomActions(node: SnapshotNode): string {
  const actions = node.actions?.filter((action) => action.trim().length > 0);
  if (!actions || actions.length === 0) {
    return '';
  }
  // App-authored strings on a one-line-per-node surface: quotes and backslashes
  // get the same escaping as text previews, and control characters collapse to
  // spaces so a name containing a newline cannot split one node across lines.
  return ` actions: [${actions
    .map((action) => `"${escapePreviewText(collapseControlCharacters(action))}"`)
    .join(', ')}]`;
}

function collapseControlCharacters(value: string): string {
  return (
    value
      // Whitespace folds the way text previews already fold it (newlines, tabs).
      .replaceAll(/\s+/g, ' ')
      // Remaining C0/C1 controls are zero-width but can still corrupt a terminal.
      // eslint-disable-next-line no-control-regex
      .replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, '')
      .trim()
  );
}

export function displayLabel(node: SnapshotNode, type: string): string {
  const label = node.label?.trim();
  if (label && shouldSuppressScrollContainerLabel(type, label)) {
    return '';
  }
  const value = node.value?.trim();
  if (isEditableRole(node, type)) {
    // A secure field's value is the secret, or its masked length: the label stands in for it.
    if (value && node.password !== true) return value;
    if (label) return label;
  } else if (label) {
    return label;
  }
  if (value) return value;
  const identifier = node.identifier?.trim();
  if (!identifier) return '';
  if (
    isGenericResourceId(identifier) &&
    (type === 'group' || type === 'image' || type === 'list' || type === 'collection')
  ) {
    return '';
  }
  return identifier;
}

/**
 * The state markers every rendering path prints, and the states a snapshot diff compares: the diff
 * renders its lines without text-surface summarizing, and a fact it weighs has to be visible in the
 * line it prints, or a flip reads as a changed pair whose two lines look identical. Both checked
 * answers render, since a checkable control shown plain would hide that it toggles; a node that
 * cannot be checked carries neither.
 */
export function stateMarkers(node: SnapshotNode): string[] {
  const markers: string[] = [];
  if (node.enabled === false) markers.push('disabled');
  if (node.selected === true) markers.push('selected');
  if (node.checked !== undefined) markers.push(node.checked ? 'checked' : 'unchecked');
  return markers;
}

/**
 * A labeled node prints its label, so a non-editable node's `value` (a slider's percentage, a picker
 * wheel's selection) would otherwise never reach the text line. It rides along as metadata only when
 * nothing else in the line carries it: editable nodes print the value as their label, an unlabeled
 * node falls back to its value, a checkable control prints its state, and a secure field's value is
 * never printed. Shared with the diff key so a value-only change reads as a changed pair, not as
 * `+0 -0`.
 */
export function valueMarker(node: SnapshotNode, type: string): string | undefined {
  if (isEditableRole(node, type) || node.checked !== undefined) return undefined;
  const label = node.label?.trim();
  if (!label || shouldSuppressScrollContainerLabel(type, label)) return undefined;
  const value = collapseControlCharacters(node.value ?? '');
  if (!value || value === collapseControlCharacters(label)) return undefined;
  return `value:"${escapePreviewText(buildTextPreview(value))}"`;
}

/**
 * The one predicate for "this node's value is its text": `displayLabel` prints the value first for
 * these nodes and `valueMarker` skips them, so the two cannot drift. Secure fields count, by role
 * or by the producer's `password` / `editable` facts, whatever display role their type maps to.
 */
function isEditableRole(node: SnapshotNode, type: string): boolean {
  return (
    type === 'text-field' ||
    type === 'text-view' ||
    type === 'search' ||
    type === 'securetextfield' ||
    node.editable === true ||
    node.password === true
  );
}

function shouldSuppressScrollContainerLabel(type: string, label: string): boolean {
  if (type !== 'scroll-area' && type !== 'list' && type !== 'collection' && type !== 'table') {
    return false;
  }
  return isSystemScrollIndicatorLabel(label);
}

function isGenericResourceId(value: string): boolean {
  return /^[\w.]+:id\/[\w.-]+$/i.test(value);
}

function resolveDisplayLabel(
  node: SnapshotNode,
  type: string,
  options: SnapshotLineFormatOptions,
  textSurface: { text: string; isLargeSurface: boolean; shouldSummarize: boolean },
): string {
  if (!options.summarizeTextSurfaces) {
    return displayLabel(node, type);
  }
  if (!textSurface.shouldSummarize) {
    return displayLabel(node, type);
  }
  const semanticLabel = semanticSurfaceLabel(node, type, textSurface.text);
  return semanticLabel || displayLabel(node, type);
}

function buildLineMetadata(
  node: SnapshotNode,
  type: string,
  options: SnapshotLineFormatOptions,
  textSurface: { text: string; isLargeSurface: boolean; shouldSummarize: boolean },
): string[] {
  const metadata = [...stateMarkers(node), ...(node.presentationHints ?? [])];
  const value = valueMarker(node, type);
  if (value) metadata.push(value);
  if (!options.summarizeTextSurfaces) {
    return uniqueMetadata(metadata);
  }
  if (node.focused === true) metadata.push('focused');
  if (isEditableRole(node, type)) metadata.push('editable');
  const placeholder = collapseControlCharacters(node.placeholder ?? '');
  if (isEditableRole(node, type) && !trimText(node.label) && !trimText(node.value) && placeholder) {
    metadata.push(`placeholder:"${escapePreviewText(placeholder)}"`);
  }
  if (looksScrollable(node, type)) metadata.push('scrollable');
  if (!textSurface.shouldSummarize) {
    return uniqueMetadata(metadata);
  }
  metadata.push(`preview:"${escapePreviewText(buildTextPreview(textSurface.text))}"`);
  metadata.push('truncated');
  return uniqueMetadata(metadata);
}

function semanticSurfaceLabel(node: SnapshotNode, type: string, text: string): string {
  const label = trimText(node.label);
  if (label && label !== text) {
    return label;
  }
  const identifier = trimText(node.identifier);
  if (identifier && !isGenericResourceId(identifier) && identifier !== text) {
    return identifier;
  }
  switch (type) {
    case 'text':
    case 'text-view':
      return 'Text view';
    case 'text-field':
      return 'Text field';
    case 'search':
      return 'Search field';
    default:
      return '';
  }
}

function looksScrollable(node: SnapshotNode, type: string): boolean {
  if (type === 'scroll-area') {
    return true;
  }
  if (isScrollIndicatorNode(node)) {
    return false;
  }
  const rawType = (node.type ?? '').toLowerCase();
  const rawRole = `${node.role ?? ''} ${node.subrole ?? ''}`.toLowerCase();
  return rawType.includes('scroll') || rawRole.includes('scroll');
}

function escapePreviewText(value: string): string {
  return value.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`);
}

function uniqueMetadata(values: string[]): string[] {
  return [...new Set(values)];
}
