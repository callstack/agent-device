import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { Point, SnapshotAddressableNode, SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { normalizeRect } from '@agent-device/kernel/rect-center';
import { normalizeRef, snapshotNodeKind } from '@agent-device/kernel/snapshot';
import {
  createSnapshotVisibility,
  isFillableType,
  isScrollableNodeLike,
} from '@agent-device/contracts/snapshot';
import type { Platform } from '@agent-device/kernel/device';
import { INTERACTION_ERROR_REASONS } from './interaction-error.ts';
import {
  isDescendantOf,
  isPointBesideFloatingBar,
  resolveInteractionTouchPoint,
  type InteractionTouchPointResolution,
} from './interaction-touch-point.ts';
import type { TouchWarningReason } from '@agent-device/contracts/interaction';

export type FocusTarget =
  | { kind: 'target'; node: SnapshotAddressableNode }
  | { kind: 'disabled-field'; node: SnapshotAddressableNode }
  | { kind: 'several-fields'; fields: SnapshotAddressableNode[] };

/**
 * What an action that means to focus a text field should aim at. A touch point treats a field as a
 * competitor to avoid, so this has to run first. The field the locator named, or the one holding what
 * it named, wins over anything the promoted match contains; otherwise the match's outermost on-screen
 * fields decide.
 */
export function resolveFocusTarget(input: {
  located: SnapshotNode;
  resolved: SnapshotAddressableNode;
  nodes: readonly SnapshotNode[];
  platform: Platform;
}): FocusTarget {
  const { located, resolved, nodes, platform } = input;
  const named = locatedToResolved(located, resolved, nodes).find(
    (node): node is SnapshotAddressableNode => isAddressable(node) && isTextField(node, platform),
  );
  if (named) {
    return named.enabled === false
      ? { kind: 'disabled-field', node: named }
      : { kind: 'target', node: named };
  }
  const fields = collectOutermostTextFields(resolved, nodes, platform);
  const enabled = fields.filter((field) => field.enabled !== false);
  if (enabled.length > 1) return { kind: 'several-fields', fields: enabled };
  if (enabled[0]) return { kind: 'target', node: enabled[0] };
  return fields[0]
    ? { kind: 'disabled-field', node: fields[0] }
    : { kind: 'target', node: resolved };
}

/** Promotion climbs to an ancestor or settles on a same-rect descendant, so only a climb has a path. */
function locatedToResolved(
  located: SnapshotNode,
  resolved: SnapshotNode,
  nodes: readonly SnapshotNode[],
): SnapshotNode[] {
  const byIndex = new Map(nodes.map((entry) => [entry.index, entry]));
  if (!isDescendantOf(located, resolved, byIndex)) return [located, resolved];
  const path = [located];
  let current = parentOf(located, byIndex);
  while (current && current.index !== resolved.index) {
    path.push(current);
    current = parentOf(current, byIndex);
  }
  return [...path, resolved];
}

function parentOf(
  node: SnapshotNode,
  byIndex: ReadonlyMap<number, SnapshotNode>,
): SnapshotNode | undefined {
  return typeof node.parentIndex === 'number' ? byIndex.get(node.parentIndex) : undefined;
}

function collectOutermostTextFields(
  node: SnapshotNode,
  nodes: readonly SnapshotNode[],
  platform: Platform,
): SnapshotAddressableNode[] {
  const byIndex = new Map(nodes.map((entry) => [entry.index, entry]));
  const visibility = createSnapshotVisibility([...nodes]);
  const fields = nodes.filter(
    (candidate): candidate is SnapshotAddressableNode =>
      isAddressable(candidate) &&
      isTextField(candidate, platform) &&
      isDescendantOf(candidate, node, byIndex) &&
      hasUsableRect(candidate) &&
      visibility.isVisibleOnScreen(candidate),
  );
  return fields.filter((field) => !fields.some((other) => isDescendantOf(field, other, byIndex)));
}

/** Visibility reads a node without bounds as visible, but a touch point could not aim at it. */
function hasUsableRect(node: SnapshotNode): boolean {
  const rect = normalizeRect(node.rect);
  return rect !== null && rect.width > 0 && rect.height > 0;
}

function isAddressable(node: SnapshotNode): node is SnapshotAddressableNode {
  return node.ref !== undefined;
}

/** An untyped node is lenient for a fill guard, but here being a field would make it the target. */
function isTextField(node: SnapshotNode, platform: Platform): boolean {
  return (
    node.editable ??
    (node.password === true ||
      (Boolean(node.type?.trim()) && isFillableType(node.type ?? '', platform)))
  );
}

/**
 * The scroll container a target with no usable frame may be scrolled out of (#4451): the nearest
 * scrollable sibling listed before it. That is the shape Flutter publishes on iOS: its
 * accessibility container lists a scroll view and then that scroll view's content, and keeps the
 * scrolled-out content with a zero-area frame. A target under a framed scroll ancestor never
 * reaches here, because the off-screen stage refuses it first.
 */
function findPrecedingScrollContainer(
  node: SnapshotNode,
  nodes: SnapshotState['nodes'],
): SnapshotNode | null {
  return (
    nodes
      .filter(
        (candidate) =>
          candidate.parentIndex === node.parentIndex &&
          candidate.index < node.index &&
          hasUsableRect(candidate) &&
          isScrollableNodeLike(candidate),
      )
      .at(-1) ?? null
  );
}

/**
 * The recovery for a target with no usable frame beside a scroll container. The frame that
 * refuses the touch point is also the one that would have named the direction, so the hint names
 * the command and leaves the direction open; the off-screen stage owns the directed form.
 */
function scrollContainerRecovery(
  node: SnapshotNode,
  nodes: SnapshotState['nodes'],
  shellQuotedSelector: string | undefined,
): { scrollContainerRef?: string; hint?: string } {
  if (hasUsableRect(node)) return {};
  const container = findPrecedingScrollContainer(node, nodes);
  if (!container) return {};
  const recovery = shellQuotedSelector
    ? `run scroll <direction> --until ${shellQuotedSelector} to bring it on screen, then retry with the same selector.`
    : 'scroll toward it, then retry with a selector (e.g. text=/id=) rather than an @ref — the scroll expires the ref frame, so re-run snapshot -i before reusing any @ref.';
  return {
    ...(container.ref ? { scrollContainerRef: container.ref } : {}),
    hint: `The target reports no frame, so nothing confirms it is on screen, and the frame names no direction. It may be scrolled out of a scrollable container: ${recovery}`,
  };
}

/** The touch point of a node inside what the screen and its scroll container show. */
export function resolveVisibleTouchPoint(
  node: SnapshotNode,
  nodes: SnapshotState['nodes'],
  tap?: boolean,
): InteractionTouchPointResolution {
  const visibility = createSnapshotVisibility(nodes);
  const effectiveViewport = visibility.resolveEffectiveViewport(node);
  const rootViewport = node.rect ? visibility.resolveViewport(node.rect) : null;
  return resolveInteractionTouchPoint(nodes, node, {
    parentOwnedBounds: [effectiveViewport, rootViewport].filter((rect) => rect !== null),
    tap,
  });
}

const MAX_COMPETITOR_REFS = 5;
const MAX_COMPETITOR_LABEL_LENGTH = 80;
const COMPETITOR_HINT_REASON =
  'Every safely tappable region of the parent belongs to one of its child controls.';
const GENERIC_COMPETITOR_HINT = `Tap the specific interactive child you intend, or use a more specific selector. ${COMPETITOR_HINT_REASON}`;

export function resolveNodeTouchPoint(
  node: SnapshotNode,
  nodes: SnapshotState['nodes'],
  request: {
    tap?: boolean;
    invalidMessage: string;
    blockedTargetLabel: string;
    /**
     * True only when `nodes` is the caller's still-active complete ref frame (ADR 0014), so
     * competitor `@eN` refs named in the hint are immediately actionable without a fresh snapshot.
     */
    competitorRefsActionable?: boolean;
  } & (
    | { blockedTargetDetails: { ref: string }; shellQuotedSelector?: never }
    /**
     * The recovery names a command that takes the selector, so the caller hands it over as one
     * shell word: this entry's eager closure stops short of the kernel's `shellQuote`.
     */
    | { blockedTargetDetails: { selector: string }; shellQuotedSelector: string }
  ),
): Point {
  const resolution = resolveVisibleTouchPoint(node, nodes, request.tap);
  if (resolution.kind === 'resolved') return resolution.point;
  if (resolution.kind === 'invalid') {
    throw discloseDispatch(
      new AppError('COMMAND_FAILED', request.invalidMessage, {
        reason: INTERACTION_ERROR_REASONS.targetBoundsInvalid.reason,
        ...bareTargetDetails(request.blockedTargetDetails),
        ...scrollContainerRecovery(node, nodes, request.shellQuotedSelector),
      }),
      'no',
    );
  }
  const competitorRefBodies = resolution.competitorRefs.slice(0, MAX_COMPETITOR_REFS);
  throw discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      `${request.blockedTargetLabel} has no parent-owned touch point outside its interactive descendants`,
      {
        reason: INTERACTION_ERROR_REASONS.coveredByInteractiveDescendants.reason,
        ...request.blockedTargetDetails,
        competitorRefs: competitorRefBodies.map((ref) => `@${ref}`),
        competitorCount: resolution.competitorCount,
        hint: coveredByInteractiveDescendantsHint(
          nodes,
          competitorRefBodies,
          resolution.competitorCount,
          request.competitorRefsActionable === true,
        ),
      },
    ),
    'no',
  );
}

function coveredByInteractiveDescendantsHint(
  nodes: readonly SnapshotNode[],
  competitorRefBodies: readonly string[],
  competitorCount: number,
  refsActionable: boolean,
): string {
  const competitors = resolveCompetitorNodes(nodes, competitorRefBodies);
  if (competitors.length === 0) return GENERIC_COMPETITOR_HINT;
  return refsActionable
    ? formatActionableCompetitorsHint(competitors, competitorCount)
    : formatDescriptiveCompetitorsHint(competitors, competitorCount);
}

function resolveCompetitorNodes(
  nodes: readonly SnapshotNode[],
  competitorRefBodies: readonly string[],
): SnapshotAddressableNode[] {
  const byRef = new Map<string, SnapshotAddressableNode>();
  for (const candidate of nodes) {
    if (isAddressable(candidate)) byRef.set(candidate.ref, candidate);
  }
  return competitorRefBodies
    .map((ref) => byRef.get(ref))
    .filter((candidate): candidate is SnapshotAddressableNode => candidate !== undefined);
}

function formatActionableCompetitorsHint(
  competitors: readonly SnapshotAddressableNode[],
  competitorCount: number,
): string {
  const items = competitors.map((candidate) => {
    const kind = snapshotNodeKind(candidate);
    const label = sanitizeCompetitorLabel(candidate.label);
    return label ? `@${candidate.ref} [${kind}] "${label}"` : `@${candidate.ref} [${kind}]`;
  });
  const target = formatCompetitorTargetList(items, competitorCount, false);
  return `Act on ${target}, or use a more specific selector. ${COMPETITOR_HINT_REASON}`;
}

function formatDescriptiveCompetitorsHint(
  competitors: readonly SnapshotAddressableNode[],
  competitorCount: number,
): string {
  if (!competitors.some((candidate) => sanitizeCompetitorLabel(candidate.label).length > 0)) {
    return GENERIC_COMPETITOR_HINT;
  }
  const items = competitors.map((candidate) => {
    const kind = snapshotNodeKind(candidate);
    const label = sanitizeCompetitorLabel(candidate.label);
    return label ? `${kind} "${label}"` : kind;
  });
  const target = formatCompetitorTargetList(items, competitorCount, true);
  const inspectRef = competitorCount === 1 && items.length === 1 ? 'its ref' : 'their refs';
  return (
    `Act on ${target} using a more specific selector, or run snapshot -i to inspect ${inspectRef}. ` +
    COMPETITOR_HINT_REASON
  );
}

function formatCompetitorTargetList(
  items: readonly string[],
  competitorCount: number,
  wrapSingle: boolean,
): string {
  if (competitorCount === 1 && items.length === 1) {
    return wrapSingle ? `its interactive child (${items[0]})` : `its interactive child ${items[0]}`;
  }
  const remaining = Math.max(0, competitorCount - items.length);
  const suffix = remaining > 0 ? `; +${remaining} more` : '';
  return `one of its interactive children (${items.join(', ')}${suffix})`;
}

function sanitizeCompetitorLabel(label: string | undefined): string {
  if (!label) return '';
  const collapsed = label
    .replaceAll(/[\r\n]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .replaceAll('"', '')
    .trim();
  if (collapsed.length <= MAX_COMPETITOR_LABEL_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_COMPETITOR_LABEL_LENGTH - 1).trimEnd()}…`;
}

/** The disclosure of a tap that no point of its target could keep clear of a floating bar. */
export function describeTapBesideFloatingBar(
  targets: readonly { node?: SnapshotNode; point?: Point }[],
  jitterPx = 0,
): { warningReason?: TouchWarningReason; warning?: string } {
  const beside = targets.some(
    ({ node, point }) => node && point && isPointBesideFloatingBar(node, point, jitterPx),
  );
  if (!beside) return {};
  return {
    warningReason: 'floating_bar_may_take_touch',
    warning:
      'A floating toolbar takes touches just outside its frame and may have taken this one. ' +
      'If nothing changed, scroll the target clear of the toolbar, take a fresh snapshot -i, and retry.',
  };
}

/** `details.ref` is the bare ref body on every reason; the blocked-target label keeps its `@`. */
function bareTargetDetails(
  details: { ref: string } | { selector: string },
): { ref: string } | { selector: string } {
  return 'ref' in details ? { ref: normalizeRef(details.ref) ?? details.ref } : details;
}
