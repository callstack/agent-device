import type { SnapshotCommandOptions } from '../../runtime-types.ts';
import {
  buildSnapshotPresentationKey,
  type Rect,
  type SnapshotNode,
  type SnapshotPresentation,
  type SnapshotUnchanged,
} from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';

type SnapshotIdentity = {
  previousAppBundleId?: string;
  currentAppBundleId?: string;
};

export function ensureSnapshotPresentationKey(
  snapshot: SnapshotState,
  options: SnapshotCommandOptions,
): SnapshotState {
  if (snapshot.presentationKey) return snapshot;
  const presentation: SnapshotPresentation = {
    interactiveOnly: options.interactiveOnly,
    depth: options.depth,
    scope: options.scope,
    raw: options.raw,
    customActions: options.customActions,
  };
  return {
    ...snapshot,
    presentationKey: buildSnapshotPresentationKey(presentation),
    presentation,
  };
}

export function buildUnchangedSnapshotMetadata(params: {
  previous: SnapshotState | undefined;
  current: SnapshotState;
  options: SnapshotCommandOptions;
  identity?: SnapshotIdentity;
}): SnapshotUnchanged | undefined {
  const { previous, current, options, identity } = params;
  if (options.forceFull === true || options.raw === true) return undefined;
  if (!previous) return undefined;
  if (previous.comparisonSafe === false || current.comparisonSafe === false) return undefined;
  if (!hasSameSnapshotIdentity(previous, current, identity)) return undefined;
  if (!previous.presentationKey || previous.presentationKey !== current.presentationKey) {
    return undefined;
  }
  if (!areSnapshotPresentationsEquivalent(previous, current)) return undefined;
  const scope = options.scope?.trim();
  return {
    ageMs: Math.max(0, current.createdAt - previous.createdAt),
    nodeCount: current.nodes.length,
    ...(options.interactiveOnly === true ? { interactiveOnly: true } : {}),
    ...(scope ? { scope } : {}),
  };
}

function hasSameSnapshotIdentity(
  previous: SnapshotState,
  current: SnapshotState,
  identity: SnapshotIdentity | undefined,
): boolean {
  if (previous.backend && current.backend && previous.backend !== current.backend) {
    return false;
  }
  if (
    identity?.previousAppBundleId &&
    identity.currentAppBundleId &&
    identity.previousAppBundleId !== identity.currentAppBundleId
  ) {
    return false;
  }
  return true;
}

function areSnapshotPresentationsEquivalent(
  previous: SnapshotState,
  current: SnapshotState,
): boolean {
  if (previous.truncated !== current.truncated) return false;
  return (
    previous.nodes.length === current.nodes.length &&
    previous.nodes.every((node, index) => areSnapshotNodesEquivalent(node, current.nodes[index]!))
  );
}

// Some native text-entry/visibility facts are not rendered; refs and process ids are volatile.
// Inheritance markers are output-only: this comparison runs before label deduplication.
// Role evidence that is not rendered (`iosValueSemantics`, `roleContext`) compares through `kind`.
type ComparableSnapshotNode = Omit<
  SnapshotNode,
  | 'ref'
  | 'pid'
  | 'hintShowing'
  | 'selectionStart'
  | 'selectionEnd'
  | 'visibleToUser'
  | 'importantForAccessibility'
  | 'userInteractionEnabled'
  | 'inheritsLabel'
  | 'inheritsIdentifier'
  | 'iosValueSemantics'
  | 'roleContext'
>;

type ScalarPresentationField = Exclude<
  keyof ComparableSnapshotNode,
  'rect' | 'visiblePoint' | 'coveredBy' | 'presentationHints' | 'actions'
>;

const PRESENTATION_SCALAR_FIELDS = {
  index: true,
  depth: true,
  parentIndex: true,
  type: true,
  // Resolved from the node's own compared facts (resolveSnapshotRole); listed for exhaustiveness
  // against ComparableSnapshotNode.
  kind: true,
  role: true,
  subrole: true,
  label: true,
  value: true,
  contentDescription: true,
  text: true,
  textClipped: true,
  identifier: true,
  enabled: true,
  editable: true,
  password: true,
  selected: true,
  checked: true,
  focused: true,
  heading: true,
  roleDescription: true,
  placeholder: true,
  hittable: true,
  clickable: true,
  focusable: true,
  longClickable: true,
  scrollable: true,
  bundleId: true,
  systemBar: true,
  appName: true,
  windowTitle: true,
  surface: true,
  keyboardOwned: true,
  inputMethodWindow: true,
  hiddenContentAbove: true,
  hiddenContentBelow: true,
  interactionBlocked: true,
} satisfies Record<ScalarPresentationField, true>;

const PRESENTATION_SCALAR_KEYS = Object.keys(
  PRESENTATION_SCALAR_FIELDS,
) as ScalarPresentationField[];

function areSnapshotNodesEquivalent(previous: SnapshotNode, current: SnapshotNode): boolean {
  return (
    PRESENTATION_SCALAR_KEYS.every((field) => previous[field] === current[field]) &&
    areRectsEquivalent(previous.rect, current.rect) &&
    arePointsEquivalent(previous.visiblePoint, current.visiblePoint) &&
    areCoveringNodesEquivalent(previous.coveredBy, current.coveredBy) &&
    areStringArraysEquivalent(previous.presentationHints, current.presentationHints) &&
    areStringArraysEquivalent(previous.actions, current.actions)
  );
}

function arePointsEquivalent(
  previous: SnapshotNode['visiblePoint'],
  current: SnapshotNode['visiblePoint'],
): boolean {
  if (!previous || !current) return previous === current;
  return previous.x === current.x && previous.y === current.y;
}

/** The occlusion scan's cover description is presentation evidence: two captures agree when every carried component does. */
function areCoveringNodesEquivalent(
  previous: SnapshotNode['coveredBy'],
  current: SnapshotNode['coveredBy'],
): boolean {
  if (!previous || !current) return previous === current;
  return (
    previous.kind === current.kind &&
    previous.label === current.label &&
    previous.persistentBar === current.persistentBar &&
    previous.scrollCanReveal === current.scrollCanReveal &&
    areRectsEquivalent(previous.rect, current.rect)
  );
}

function areRectsEquivalent(previous: Rect | undefined, current: Rect | undefined): boolean {
  if (!previous || !current) return previous === current;
  return (
    previous.x === current.x &&
    previous.y === current.y &&
    previous.width === current.width &&
    previous.height === current.height
  );
}

function areStringArraysEquivalent(
  previous: readonly string[] | undefined,
  current: readonly string[] | undefined,
): boolean {
  if (!previous || !current) return previous === current;
  return (
    previous.length === current.length && previous.every((value, index) => value === current[index])
  );
}
