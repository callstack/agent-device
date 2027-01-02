import { promises as fs } from 'node:fs';
import {
  centerOfRect,
  type Rect,
  type ScreenshotOverlayRef,
  type SnapshotNode,
} from '@agent-device/kernel/snapshot';
import { type SnapshotState } from '@agent-device/contracts/snapshot-model';
import { decodePngAsync, encodePngAsync } from './png-worker-client.ts';
import {
  projectSnapshotRectToScreenshot,
  resolveScreenshotFrame,
  resolveSnapshotBounds,
} from './snapshot-rect-projection.ts';
import { analyzeReactNativeOverlay } from './react-native-overlay.ts';
import { reactNativeOverlaySurfaceFromCapture } from '@agent-device/contracts/react-native-overlay';
import {
  buildSnapshotNodeMap,
  findSnapshotAncestor,
  isMeaningfulSignal,
  isViewportRootNode,
  normalizeType,
} from '@agent-device/contracts/snapshot';
import {
  isAndroidUnlabeledClickableSource,
  resolveAndroidOverlaySourceRect,
} from './screenshot-overlay-android.ts';
import { drawOverlayRef } from './screenshot-overlay-draw.ts';
import { clamp, hasPositiveRect, rectArea, rectContains } from './screenshot-overlay-rects.ts';

const MAX_OVERLAY_REFS = 24;
const ACTIONABLE_ROLE_TYPES = [
  'button',
  'link',
  'menu',
  'tab',
  'textfield',
  'searchfield',
  'securetextfield',
  'checkbox',
  'radio',
  'switch',
  'cell',
] as const;

type OverlayCandidate = Omit<ScreenshotOverlayRef, 'center'> & {
  score: number;
};

export type OverlayDisplay = {
  density: number;
  beforeResize?: { width: number; height: number };
};

export async function annotateScreenshotWithRefs(params: {
  screenshotPath: string;
  display?: OverlayDisplay;
  snapshot: SnapshotState;
  maxRefs?: number;
}): Promise<ScreenshotOverlayRef[]> {
  const screenshotBuffer = await fs.readFile(params.screenshotPath);
  // Decode/encode run on the PNG worker thread so multi-MB screenshots do not
  // block the daemon event loop; overlay drawing itself is cheap.
  const png = await decodePngAsync(screenshotBuffer, 'screenshot');
  const overlayRefs = buildScreenshotOverlayRefs(params.snapshot, png.width, png.height, {
    maxRefs: params.maxRefs,
    display: params.display,
  });

  for (const overlayRef of overlayRefs) {
    drawOverlayRef(png, overlayRef);
  }

  await fs.writeFile(params.screenshotPath, await encodePngAsync(png));
  return overlayRefs;
}

function displayBounds(display: OverlayDisplay, width: number, height: number): Rect {
  const source = display.beforeResize ?? { width, height };
  return {
    x: 0,
    y: 0,
    width: source.width / display.density,
    height: source.height / display.density,
  };
}

export function buildScreenshotOverlayRefs(
  snapshot: SnapshotState,
  screenshotWidth: number,
  screenshotHeight: number,
  options: { maxRefs?: number; display?: OverlayDisplay } = {},
): ScreenshotOverlayRef[] {
  // A simulator display capture includes the space outside a windowed app.
  const snapshotBounds = options.display
    ? displayBounds(options.display, screenshotWidth, screenshotHeight)
    : resolveSnapshotBounds(snapshot.nodes);

  const nodeByIndex = buildSnapshotNodeMap(snapshot.nodes);
  const descendantLabels = buildDescendantOverlayLabels(snapshot.nodes, nodeByIndex);
  const candidatesByRef = new Map<string, OverlayCandidate>();
  for (const node of snapshot.nodes) {
    if (node.interactionBlocked || !isOverlaySourceNode(snapshot, snapshotBounds, node)) continue;
    const target = resolveOverlayTarget(snapshot, nodeByIndex, node);
    // The overlay labels each box with the ref an agent would act on, so a target the capture
    // issued no ref for gets no box: nothing can be addressed by it.
    if (!target?.ref || !target.rect || !hasPositiveRect(target.rect)) continue;
    const label = resolveOverlayLabel(node, target, descendantLabels);
    const score = scoreOverlayCandidate(node, target, label);
    const overlaySourceRect = resolveOverlaySourceRect(snapshot, target, snapshot.nodes);
    const overlayRect = projectRectToScreenshot(
      snapshot,
      snapshotBounds,
      overlaySourceRect,
      screenshotWidth,
      screenshotHeight,
    );
    if (!hasPositiveRect(overlayRect)) continue;
    const existing = candidatesByRef.get(target.ref);
    if (!existing || score > existing.score) {
      candidatesByRef.set(target.ref, {
        ref: target.ref,
        label,
        rect: target.rect,
        overlayRect,
        score,
      });
    }
  }
  addReactNativeOverlayActionCandidates(
    snapshot,
    snapshotBounds,
    candidatesByRef,
    screenshotWidth,
    screenshotHeight,
  );

  removeCoveredMarkers(snapshot.nodes, candidatesByRef);
  const ranked = suppressContainedCandidates([...candidatesByRef.values()])
    .sort(compareOverlayCandidatesByScore)
    .slice(0, options.maxRefs ?? MAX_OVERLAY_REFS)
    .sort(compareOverlayCandidatesByPosition);

  return ranked.map((candidate) => ({
    ref: candidate.ref,
    label: candidate.label,
    rect: candidate.rect,
    overlayRect: candidate.overlayRect,
    center: centerOfRect(candidate.overlayRect),
  }));
}

function removeCoveredMarkers(
  nodes: readonly SnapshotNode[],
  candidates: Map<string, OverlayCandidate>,
): void {
  for (const node of nodes) {
    if (node.interactionBlocked && node.ref) candidates.delete(node.ref);
  }
}

function addReactNativeOverlayActionCandidates(
  snapshot: SnapshotState,
  snapshotBounds: Rect | null,
  candidatesByRef: Map<string, OverlayCandidate>,
  screenshotWidth: number,
  screenshotHeight: number,
): void {
  const overlay = analyzeReactNativeOverlay(
    snapshot.nodes,
    reactNativeOverlaySurfaceFromCapture(snapshot),
  );
  const action = overlay.primaryAction;
  if (!action?.ref || !action.rect || !hasPositiveRect(action.rect)) return;

  const overlayRect = projectRectToScreenshot(
    snapshot,
    snapshotBounds,
    action.rect,
    screenshotWidth,
    screenshotHeight,
  );
  if (!hasPositiveRect(overlayRect)) return;
  const candidate: OverlayCandidate = {
    ref: action.ref,
    label: action.label,
    rect: action.rect,
    overlayRect,
    score: 100,
  };
  const existing = candidatesByRef.get(action.ref);
  candidatesByRef.set(
    action.ref,
    existing
      ? {
          ...existing,
          score: Math.max(existing.score, candidate.score),
        }
      : candidate,
  );
}

function resolveOverlaySourceRect(
  snapshot: SnapshotState,
  target: SnapshotNode,
  nodes: SnapshotState['nodes'],
): Rect {
  if (snapshot.backend !== 'android') return target.rect!;
  return (
    resolveAndroidOverlaySourceRect(target, nodes, hasActionableRole, (node) =>
      Boolean(resolveNodeOverlayLabel(node)),
    ) ?? target.rect!
  );
}

function isOverlaySourceNode(
  snapshot: SnapshotState,
  snapshotBounds: Rect | null,
  node: SnapshotNode,
): boolean {
  const hasTextSignal =
    [node.label, node.value].some(isOverlaySignal) ||
    isMeaningfulOverlayIdentifier(node.identifier);
  if (isAndroidUnlabeledClickableSource(snapshot, snapshotBounds, node)) return true;
  if (hasActionableRole(node)) return hasTextSignal;
  return hasTextSignal && isProxyOverlayNode(node);
}

function resolveOverlayTarget(
  snapshot: SnapshotState,
  nodeByIndex: ReadonlyMap<number, SnapshotNode>,
  node: SnapshotNode,
): SnapshotNode | null {
  const { nodes } = snapshot;
  const nearest = (predicate: (ancestor: SnapshotNode) => boolean) =>
    findSnapshotAncestor(nodes, node, nodeByIndex, (ancestor) =>
      predicate(ancestor) ? ancestor : null,
    );
  const target =
    [
      isOverlayActionableNode(node) ? node : null,
      nearest(isOverlayActionableNode),
      node.hittable ? node : null,
      nearest((parent) => parent.hittable === true),
    ].find(isUsableOverlayTarget) ?? null;
  // A flattened menu can otherwise put one ListView marker between unrelated titles.
  if (
    snapshot.backend === 'android' &&
    node.type === 'android.widget.TextView' &&
    target?.type === 'android.widget.ListView' &&
    node.parentIndex === target.index &&
    node.ref &&
    hasPositiveRect(node.rect)
  )
    return node;
  return target;
}

function resolveOverlayLabel(
  source: SnapshotNode,
  target: SnapshotNode,
  descendantLabels: ReadonlyMap<string, string>,
): string | undefined {
  const sourceLabel = resolveNodeOverlayLabel(source);
  if (source.ref !== target.ref && sourceLabel) return sourceLabel;
  const descendantLabel = target.ref ? descendantLabels.get(target.ref) : undefined;
  if (descendantLabel) return descendantLabel;
  return resolveNodeOverlayLabel(target);
}

function scoreOverlayCandidate(
  source: SnapshotNode,
  target: SnapshotNode,
  label: string | undefined,
): number {
  let score = 0;
  if (source.ref === target.ref) score += 4;
  if (target.hittable) score += 3;
  if (hasActionableRole(target)) score += 3;
  if (hasActionableRole(source)) score += 2;
  if (label) score += 2;
  if (isMeaningfulOverlayIdentifier(target.identifier)) score += 1;
  if (isMeaningfulSignal(target.value)) score += 1;
  return score;
}

function suppressContainedCandidates(candidates: OverlayCandidate[]): OverlayCandidate[] {
  const kept: OverlayCandidate[] = [];
  // Candidate counts are intentionally bounded by snapshot-derived actionable elements
  // and a hard max overlay cap, so this quadratic duplicate pass stays small in practice.
  for (const candidate of candidates.sort(
    (left, right) => rectArea(left.overlayRect) - rectArea(right.overlayRect),
  )) {
    const duplicateIndex = kept.findIndex(
      (current) =>
        current.label !== undefined &&
        current.label === candidate.label &&
        (rectContains(current.overlayRect, candidate.overlayRect) ||
          rectContains(candidate.overlayRect, current.overlayRect)),
    );
    if (duplicateIndex === -1) {
      kept.push(candidate);
      continue;
    }
    if (rectArea(candidate.overlayRect) < rectArea(kept[duplicateIndex]!.overlayRect)) {
      kept[duplicateIndex] = candidate;
    }
  }
  return kept;
}

function projectRectToScreenshot(
  snapshot: SnapshotState,
  bounds: Rect | null,
  rect: Rect,
  screenshotWidth: number,
  screenshotHeight: number,
): Rect {
  const space = snapshot.backend === 'android' ? 'device-pixels' : 'viewport-points';
  const frame = resolveScreenshotFrame(
    { width: screenshotWidth, height: screenshotHeight },
    snapshot,
  );
  return clampRect(
    projectSnapshotRectToScreenshot(
      space,
      bounds,
      rect,
      screenshotWidth,
      screenshotHeight,
      snapshot.captureScale,
    ),
    frame.width,
    frame.height,
  );
}

function hasActionableRole(node: SnapshotNode): boolean {
  const roleText = [node.type, node.role, node.subrole]
    .map((value) => normalizeType(value ?? ''))
    .join(' ');
  return ACTIONABLE_ROLE_TYPES.some((type) => roleText.includes(type));
}

function isOverlayActionableNode(node: SnapshotNode): boolean {
  return hasActionableRole(node) && !isViewportRootNode(node);
}

function isProxyOverlayNode(node: SnapshotNode): boolean {
  const normalizedType = normalizeType(node.type ?? '');
  return (
    normalizedType.includes('statictext') ||
    normalizedType.includes('image') ||
    normalizedType.includes('text') ||
    normalizedType.includes('other')
  );
}

function isUsableOverlayTarget(node: SnapshotNode | null): node is SnapshotNode {
  return Boolean(node?.rect && hasPositiveRect(node.rect) && !isViewportRootNode(node));
}

function isOverlaySignal(value: string | undefined): boolean {
  if (!isMeaningfulSignal(value)) return false;
  return !isGenericOverlayLabel(value);
}

function isMeaningfulOverlayIdentifier(value: string | undefined): boolean {
  if (typeof value !== 'string' || !isOverlaySignal(value)) return false;
  return !isGenericOverlayIdentifier(value);
}

function resolveNodeOverlayLabel(node: SnapshotNode): string | undefined {
  const direct = [node.label, node.value].find(isOverlaySignal);
  if (direct) return direct.trim();
  if (isMeaningfulOverlayIdentifier(node.identifier)) return node.identifier!.trim();
  return undefined;
}

type DescendantLabel = Readonly<{ label: string; score: number; position: number }>;

/**
 * The best-scoring labelled descendant of every ref'd node, folded bottom-up in one post-order pass
 * (O(nodes)). Ties keep the earlier node, as a per-target scan in node order would. A node whose
 * parent chain never reaches a root (a parent cycle) contributes to no ancestor.
 */
function buildDescendantOverlayLabels(
  nodes: SnapshotState['nodes'],
  nodeByIndex: ReadonlyMap<number, SnapshotNode>,
): Map<string, string> {
  const children = collectOverlayChildren(nodes, nodeByIndex);
  const best: Array<DescendantLabel | undefined> = [];
  const visited = new Set<number>();
  const pending: Array<{ position: number; expanded: boolean }> = children.roots.map(
    (position) => ({ position, expanded: false }),
  );
  while (pending.length > 0) {
    const entry = pending.pop()!;
    if (entry.expanded) {
      best[entry.position] = foldChildLabels(nodes, children.byParent.get(entry.position), best);
      continue;
    }
    if (visited.has(entry.position)) continue;
    visited.add(entry.position);
    pending.push({ position: entry.position, expanded: true });
    for (const child of children.byParent.get(entry.position) ?? []) {
      pending.push({ position: child, expanded: false });
    }
  }
  const labels = new Map<string, string>();
  nodes.forEach((node, position) => {
    const label = best[position]?.label;
    if (node.ref && label !== undefined && !labels.has(node.ref)) labels.set(node.ref, label);
  });
  return labels;
}

function collectOverlayChildren(
  nodes: SnapshotState['nodes'],
  nodeByIndex: ReadonlyMap<number, SnapshotNode>,
): { roots: number[]; byParent: Map<number, number[]> } {
  const positions = new Map(nodes.map((node, position) => [node, position]));
  const roots: number[] = [];
  const byParent = new Map<number, number[]>();
  nodes.forEach((node, position) => {
    const { parentIndex } = node;
    const parent =
      parentIndex === undefined ? undefined : (nodeByIndex.get(parentIndex) ?? nodes[parentIndex]);
    const parentPosition = parent && parent !== node ? positions.get(parent) : undefined;
    if (parentPosition === undefined) {
      roots.push(position);
      return;
    }
    const siblings = byParent.get(parentPosition);
    if (siblings) siblings.push(position);
    else byParent.set(parentPosition, [position]);
  });
  return { roots, byParent };
}

function foldChildLabels(
  nodes: SnapshotState['nodes'],
  childPositions: readonly number[] | undefined,
  best: ReadonlyArray<DescendantLabel | undefined>,
): DescendantLabel | undefined {
  let winner: DescendantLabel | undefined;
  for (const position of childPositions ?? []) {
    const child = nodes[position]!;
    const label = resolveNodeOverlayLabel(child);
    const own = label
      ? { label, score: scoreDescendantLabelCandidate(child), position }
      : undefined;
    winner = betterDescendantLabel(betterDescendantLabel(winner, own), best[position]);
  }
  return winner;
}

function betterDescendantLabel(
  current: DescendantLabel | undefined,
  candidate: DescendantLabel | undefined,
): DescendantLabel | undefined {
  if (!current || !candidate) return current ?? candidate;
  if (candidate.score !== current.score)
    return candidate.score > current.score ? candidate : current;
  return candidate.position < current.position ? candidate : current;
}

function scoreDescendantLabelCandidate(node: SnapshotNode): number {
  let score = 0;
  const normalizedType = normalizeType(node.type ?? '');
  if (normalizedType.includes('text')) score += 2;
  if (isOverlaySignal(node.label)) score += 2;
  if (isOverlaySignal(node.value)) score += 1;
  return score;
}

function isGenericOverlayLabel(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized === 'toolbar' ||
    normalized === 'window' ||
    normalized === 'application' ||
    normalized?.startsWith('vertical scroll bar') === true
  );
}

function isGenericOverlayIdentifier(value: string): boolean {
  return /^[a-z0-9_.]+:id\/[a-z0-9_.-]+$/i.test(value.trim());
}

function compareNumericRefs(left: string, right: string): number {
  const leftValue = Number.parseInt(left.replace(/^\D+/, ''), 10);
  const rightValue = Number.parseInt(right.replace(/^\D+/, ''), 10);
  return leftValue - rightValue;
}

function clampRect(rect: Rect, width: number, height: number): Rect {
  const x = clamp(rect.x, 0, Math.max(0, width - 1));
  const y = clamp(rect.y, 0, Math.max(0, height - 1));
  const maxWidth = Math.max(1, width - x);
  const maxHeight = Math.max(1, height - y);
  return {
    x,
    y,
    width: clamp(rect.width, 1, maxWidth),
    height: clamp(rect.height, 1, maxHeight),
  };
}

function compareOverlayCandidatesByPosition(
  left: OverlayCandidate,
  right: OverlayCandidate,
): number {
  const topDelta = left.overlayRect.y - right.overlayRect.y;
  if (topDelta !== 0) return topDelta;
  const leftDelta = left.overlayRect.x - right.overlayRect.x;
  if (leftDelta !== 0) return leftDelta;
  return compareNumericRefs(left.ref, right.ref);
}

function compareOverlayCandidatesByScore(left: OverlayCandidate, right: OverlayCandidate): number {
  if (right.score !== left.score) return right.score - left.score;
  return compareOverlayCandidatesByPosition(left, right);
}
