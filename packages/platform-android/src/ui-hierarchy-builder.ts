import { attachSnapshotNodeInteractionBounds } from '@agent-device/kernel/rect-center';
import {
  type AndroidSystemChromeProvenance,
  androidSystemBarMembership,
  isAndroidSystemChromeWindowResourceId,
} from '@agent-device/contracts/android-system-chrome';
import type { AndroidSiblingOrderEvidence } from '@agent-device/contracts/capture';
import { isScrollableType, normalizeSnapshotScope } from '@agent-device/contracts/snapshot';
import {
  foldSnapshotRect,
  androidSystemBarContentClips,
  type AndroidSystemBarContentClip,
  serializeRegularSnapshotPresentationNode,
} from './snapshot-presentation-node.ts';
import {
  resolveSnapshotRole,
  type RawSnapshotNode,
  type Rect,
  type SnapshotOptions,
  type SnapshotQualityNote,
} from '@agent-device/kernel/snapshot';
import { isPositiveFiniteRect, pickLargestRect, rectContains } from '@agent-device/kernel/rect';
import {
  ANDROID_WINDOW_TYPE_INPUT_METHOD,
  COMPOSE_CONTAINER_CLASS_NAME,
  hostsWebContent,
  isAgentTarget,
  isVerticalComposeScroller,
  isVerticalWebScroller,
  readAndroidScreenReaderFacts,
  readAndroidSiblingOrder,
  type AndroidNode,
  type AndroidUiHierarchy,
} from './ui-hierarchy-node.ts';
import { collectAndroidHiddenNodes } from './ui-hierarchy-visibility.ts';
import { scopePresentedAndroidSnapshot } from './ui-hierarchy-scope.ts';
import { isCollectionContainerType, shouldIncludeAndroidNode } from './ui-hierarchy-inclusion.ts';
import { isAndroidAlertPanelIdentifier } from './alert-detection.ts';
import {
  createAndroidSnapshotPresentationNode,
  isAndroidSnapshotPresentationFailure,
  validateAndroidRegularPresentation,
  createAndroidSnapshotPresentationBudget,
  type AndroidSnapshotPresentationBudget,
  type AndroidSnapshotPresentationOptions,
} from './snapshot-presentation.ts';

type AndroidRawSnapshotNode = RawSnapshotNode & AndroidSystemChromeProvenance;

const ANDROID_PRESENTATION_WORK_UNITS_PER_NODE = 128;

export type AndroidSnapshotAnalysis = {
  rawNodeCount: number;
  maxDepth: number;
};

export type AndroidUiHierarchySnapshotOptions = SnapshotOptions & {
  keepVerticalScrollers?: true;
  androidPresentation?: AndroidSnapshotPresentationOptions;
};

export type AndroidBuiltSnapshot = {
  qualityNotes?: SnapshotQualityNote[];
  nodes: AndroidRawSnapshotNode[];
  sourceNodes: AndroidUiHierarchy[];
  occlusionContext: {
    nodes: readonly AndroidRawSnapshotNode[];
    sourceIndexByNodeIndex: ReadonlyMap<number, number>;
    androidDrawerBackground?: ReadonlySet<number>;
    androidSiblingOrderByNodeIndex: ReadonlyMap<number, AndroidSiblingOrderEvidence>;
  };
  truncated?: boolean;
  analysis: AndroidSnapshotAnalysis;
};

type AndroidSnapshotBuildState = {
  clippedNodeCount: number;
  droppedNodeCount: number;
  nodes: AndroidRawSnapshotNode[];
  sourceNodes: AndroidUiHierarchy[];
  maxNodes?: number;
  maxDepth: number;
  options: AndroidUiHierarchySnapshotOptions;
  analysis: AndroidSnapshotAnalysis;
  interactiveDescendantMemo: Map<AndroidNode, boolean>;
  /** Subtrees the regular projection hides (invisible / stale window). Empty for raw. */
  hidden: ReadonlySet<AndroidNode>;
  systemBarContentClips: ReadonlyMap<AndroidNode, AndroidSystemBarContentClip>;
  /** Compose containers mapped to the role node whose class they publish. Empty for raw. */
  composeRoleFolds: ReadonlyMap<AndroidNode, AndroidNode>;
  /** The role nodes those containers absorb, which the regular projection omits. */
  foldedComposeRoleNodes: ReadonlySet<AndroidNode>;
  virtualScrollContainer?: AndroidNode;
  /** Every node of an input method window, published as `keyboardOwned`. */
  inputMethodWindowNodes: ReadonlySet<AndroidNode>;
  /** Largest helper-reported application/window frame, used as the regular viewport fallback. */
  viewport?: Rect;
  presentationBudget: AndroidSnapshotPresentationBudget;
  drawerBackground?: Set<number>;
  presentationNodes: ReturnType<typeof createAndroidSnapshotPresentationNode>[];
  truncated: boolean;
};

export function buildUiHierarchySnapshot(
  tree: AndroidUiHierarchy,
  maxNodes: number | undefined,
  options: AndroidUiHierarchySnapshotOptions,
): AndroidBuiltSnapshot {
  const requestedDepth = options.depth ?? Number.POSITIVE_INFINITY;
  const scope = normalizeSnapshotScope(options.scope);
  const analysis = analyzeAndroidTree(tree);
  const presentationBudget = createAndroidSnapshotPresentationBudget(
    options.androidPresentation,
    Math.max(1024, analysis.rawNodeCount * ANDROID_PRESENTATION_WORK_UNITS_PER_NODE),
  );
  const state: AndroidSnapshotBuildState = {
    clippedNodeCount: 0,
    droppedNodeCount: 0,
    nodes: [],
    sourceNodes: [],
    ...(maxNodes !== undefined ? { maxNodes } : {}),
    // Under --scope, depth is relative to the scope root, which is only known once the tree is
    // presented: walk unbounded and cut after scoping.
    maxDepth: scope ? Number.POSITIVE_INFINITY : requestedDepth,
    options,
    analysis,
    interactiveDescendantMemo: new Map(),
    // C3: raw is the acquired tree (normalization only); regular additionally hides what Android
    // marks invisible and stale application windows. Daemon publication alone owns occlusion.
    hidden: new Set(),
    systemBarContentClips: new Map(),
    composeRoleFolds: new Map(),
    foldedComposeRoleNodes: new Set(),
    inputMethodWindowNodes: new Set(),
    presentationBudget,
    presentationNodes: [],
    truncated: false,
  };

  try {
    initializeAndroidSnapshotPresentation(tree, state);
    for (const root of tree.children) {
      walkUiHierarchyNode(state, root, 0);
      if (state.truncated) break;
    }
    if (!options.raw) {
      validateAndroidRegularPresentation(
        state.presentationNodes,
        state.viewport,
        presentationBudget,
      );
    }
    const occlusionContextNodes = state.nodes;
    const sourceIndexBySourceNode = new Map(
      state.sourceNodes.map((sourceNode, index) => [sourceNode, index]),
    );
    const { nodes, sourceNodes } = scope
      ? scopePresentedAndroidSnapshot(
          state,
          tree.children,
          scope,
          requestedDepth,
          presentationBudget,
        )
      : state;
    const snapshot = {
      nodes,
      sourceNodes,
      occlusionContext: {
        nodes: occlusionContextNodes,
        sourceIndexByNodeIndex: new Map(
          sourceNodes.flatMap((sourceNode, index) => {
            const sourceIndex = sourceIndexBySourceNode.get(sourceNode);
            const nodeIndex = nodes[index]?.index;
            return sourceIndex === undefined || nodeIndex === undefined
              ? []
              : [[nodeIndex, sourceIndex] as const];
          }),
        ),
        androidDrawerBackground: state.drawerBackground,
        androidSiblingOrderByNodeIndex: collectAndroidSiblingOrders(state.sourceNodes),
      },
      analysis: state.analysis,
      ...(state.clippedNodeCount + state.droppedNodeCount > 0
        ? {
            qualityNotes: [
              {
                code: 'regular-geometry-clipped' as const,
                clippedNodeCount: state.clippedNodeCount,
                droppedNodeCount: state.droppedNodeCount,
              },
            ],
          }
        : {}),
    };
    return state.truncated ? { ...snapshot, truncated: true } : snapshot;
  } catch (error) {
    if (isAndroidSnapshotPresentationFailure(error)) {
      error.analysis ??= state.analysis;
      throw error;
    }
    throw error;
  }
}

function initializeAndroidSnapshotPresentation(
  tree: AndroidUiHierarchy,
  state: AndroidSnapshotBuildState,
): void {
  state.presentationBudget.check('work');
  state.viewport = resolveAndroidSnapshotViewport(tree, state.presentationBudget);
  const hidden = collectAndroidHiddenNodes(tree, state.presentationBudget);
  state.hidden = state.options.raw ? new Set() : hidden;
  state.systemBarContentClips = androidSystemBarContentClips(
    tree.children,
    hidden,
    state.viewport,
    state.presentationBudget,
  );
  state.composeRoleFolds = state.options.raw
    ? new Map()
    : collectComposeRoleFolds(tree, state.presentationBudget);
  state.foldedComposeRoleNodes = new Set(state.composeRoleFolds.values());
  state.virtualScrollContainer = state.options.keepVerticalScrollers
    ? findVirtualScrollContainer(tree, state)
    : undefined;
  state.inputMethodWindowNodes = collectAndroidInputMethodWindowNodes(
    tree,
    state.presentationBudget,
  );
}

/**
 * Nodes of the windows Android types `TYPE_INPUT_METHOD`: the software keyboard and the navigation
 * buttons the input method draws for itself. Window membership is the structural signal, so it holds
 * for any input method package and never reaches status bar, navigation bar, or app windows.
 */
function collectAndroidInputMethodWindowNodes(
  tree: AndroidUiHierarchy,
  budget: AndroidSnapshotPresentationBudget,
): ReadonlySet<AndroidNode> {
  const nodes = new Set<AndroidNode>();
  const stack = tree.children.filter(
    (window) => window.windowType === ANDROID_WINDOW_TYPE_INPUT_METHOD,
  );
  while (stack.length > 0) {
    budget.check('work');
    const node = stack.pop()!;
    nodes.add(node);
    stack.push(...node.children);
  }
  return nodes;
}

function collectAndroidSiblingOrders(
  sourceNodes: readonly AndroidNode[],
): ReadonlyMap<number, AndroidSiblingOrderEvidence> {
  const groupByParent = new Map<AndroidNode, number>();
  const orders = new Map<number, AndroidSiblingOrderEvidence>();
  for (const [index, sourceNode] of sourceNodes.entries()) {
    const siblingOrder = readAndroidSiblingOrder(sourceNode);
    if (!siblingOrder) continue;
    let group = groupByParent.get(siblingOrder.parent);
    if (group === undefined) {
      group = groupByParent.size;
      groupByParent.set(siblingOrder.parent, group);
    }
    orders.set(index, { group, order: siblingOrder.order });
  }
  return orders;
}

/**
 * Chrome provenance is stamped HERE, while the tree still has the wrapper that
 * carries it. `shouldIncludeAndroidNode` drops `status_bar*`/`navigation_bar*`
 * wrappers and re-parents their children upward, so downstream classifiers see
 * a clock/battery/wifi leaf sitting next to real content with nothing left to
 * say which region it came from. Recording it on the way down (like
 * `ancestorHittable`) means the answer is identical in every capture shape —
 * `--raw` keeps the wrapper, a default capture drops it, both stamp the same
 * descendants.
 */
function walkUiHierarchyNode(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  depth: number,
  parentIndex?: number,
  ancestorHittable: boolean = false,
  ancestorCollection: boolean = false,
  ancestorAlertPanel: boolean = false,
  ancestorSystemChrome: boolean = false,
  ancestorWindowRect?: Rect,
  ancestorClip?: Rect,
  ancestorSystemBar?: Pick<RawSnapshotNode, 'bundleId' | 'systemBar'>,
): void {
  state.presentationBudget.check('work');
  if (shouldStopAndroidWalk(state, node, depth)) return;
  const systemBar = androidSystemBarMembership(
    node.packageName,
    node.identifier,
    ancestorSystemBar,
  );
  const clips = resolveAndroidNodeClips(state, node, ancestorClip, systemBar);
  ancestorClip = clips.presentationClip;
  const currentWindowRect = node.windowRect ?? ancestorWindowRect ?? state.viewport;
  const effectiveRect = resolveAndroidEffectiveRect(state, node, ancestorClip, currentWindowRect);
  const currentIndex = appendAndroidNodeIfPresented(
    state,
    node,
    parentIndex,
    ancestorHittable,
    ancestorCollection,
    ancestorAlertPanel,
    ancestorSystemChrome,
    effectiveRect,
    currentWindowRect,
    systemBar,
    clips.inputBounds,
  );
  const nextAncestorHittable = ancestorHittable || isAgentTarget(node);
  const nextAncestorCollection = ancestorCollection || isCollectionContainerType(node.type);
  const nextAncestorAlertPanel =
    ancestorAlertPanel || isAndroidAlertPanelIdentifier(node.identifier);
  const nextAncestorClip = resolveAndroidDescendantClip(state, node, effectiveRect, ancestorClip);
  walkAndroidChildren(
    state,
    node,
    depth,
    currentIndex,
    nextAncestorHittable,
    nextAncestorCollection,
    nextAncestorAlertPanel,
    ancestorSystemChrome || isAndroidSystemChromeWindowResourceId(node.identifier),
    currentWindowRect,
    nextAncestorClip,
    { bundleId: node.packageName ?? undefined, systemBar },
  );
}

function resolveAndroidNodeClips(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  ancestorClip: Rect | undefined,
  systemBar: RawSnapshotNode['systemBar'],
): { presentationClip?: Rect; inputBounds?: Rect } {
  if (systemBar !== undefined) return {};
  const windowClip = state.systemBarContentClips.get(node);
  const contentBounds = windowClip?.hasBarDescendants ? undefined : windowClip?.inputBounds;
  const presentationClip = foldSnapshotRect(
    ancestorClip ?? contentBounds,
    undefined,
    contentBounds,
  );
  const inputBounds = foldSnapshotRect(
    windowClip?.inputBounds ?? presentationClip,
    undefined,
    presentationClip,
  );
  return { presentationClip, inputBounds };
}

function shouldStopAndroidWalk(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  depth: number,
): boolean {
  if (state.maxNodes !== undefined && state.nodes.length >= state.maxNodes) {
    state.truncated = true;
    return true;
  }
  return depth > state.maxDepth || state.hidden.has(node);
}

function resolveAndroidEffectiveRect(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  ancestorClip: Rect | undefined,
  windowRect: Rect | undefined,
): Rect | undefined {
  return state.options.raw ? node.rect : foldSnapshotRect(node.rect, windowRect, ancestorClip);
}

function appendAndroidNodeIfPresented(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  parentIndex: number | undefined,
  ancestorHittable: boolean,
  ancestorCollection: boolean,
  ancestorAlertPanel: boolean,
  ancestorSystemChrome: boolean,
  effectiveRect: Rect | undefined,
  windowRect: Rect | undefined,
  systemBar: RawSnapshotNode['systemBar'],
  interactionBounds: Rect | undefined,
): number | undefined {
  if (state.foldedComposeRoleNodes.has(node)) return parentIndex;
  if (
    !state.options.raw &&
    isPositiveFiniteRect(node.rect) &&
    !isPositiveFiniteRect(effectiveRect)
  ) {
    state.droppedNodeCount += 1;
    return parentIndex;
  }
  if (
    !state.options.raw &&
    node !== state.virtualScrollContainer &&
    !shouldIncludeAndroidNode(
      node,
      state.options,
      ancestorHittable,
      hasInteractiveDescendant(state, node),
      ancestorCollection,
      ancestorAlertPanel,
    )
  ) {
    return parentIndex;
  }
  if (
    !state.options.raw &&
    node.rect &&
    effectiveRect &&
    (node.rect.x !== effectiveRect.x ||
      node.rect.y !== effectiveRect.y ||
      node.rect.width !== effectiveRect.width ||
      node.rect.height !== effectiveRect.height)
  ) {
    state.clippedNodeCount += 1;
  }
  const systemChrome =
    ancestorSystemChrome || isAndroidSystemChromeWindowResourceId(node.identifier);
  return appendAndroidSnapshotNode(
    state,
    node,
    parentIndex,
    systemChrome,
    effectiveRect,
    windowRect,
    systemBar,
    interactionBounds,
  );
}

function resolveAndroidDescendantClip(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  effectiveRect: Rect | undefined,
  ancestorClip: Rect | undefined,
): Rect | undefined {
  if (state.options.raw || !isAndroidScrollClipNode(node)) return ancestorClip;
  return effectiveRect;
}

// A modal drawer intercepts taps across the content, including the exposed scrim.
// Read the original siblings before interactive filtering drops their layout wrappers.
function drawerBackground(
  node: AndroidNode,
  state: AndroidSnapshotBuildState,
): AndroidNode | undefined {
  if (state.options.raw || node.type !== 'androidx.drawerlayout.widget.DrawerLayout' || !node.rect)
    return;
  const children = node.children.filter((child) => !state.hidden.has(child));
  if (children.length !== 2) return;
  const content = children.find((child) => child.rect && rectContains(child.rect, node.rect!));
  const panel = children.find((child) => child !== content);
  if (!content || !panel?.rect || panel.visibleToUser !== true) return;
  const a = readAndroidSiblingOrder(content);
  const b = readAndroidSiblingOrder(panel);
  if (!a || !b || b.order <= a.order || !isDrawerPanel(panel.rect, node.rect)) return;
  // DrawerLayout hides the content from accessibility when open, even without keyboard focus.
  if (
    readAndroidScreenReaderFacts(panel)?.important === true &&
    readAndroidScreenReaderFacts(content)?.important === false
  )
    return content;
}

function isDrawerPanel(panel: Rect, drawer: Rect): boolean {
  return (
    isPositiveFiniteRect(panel) &&
    panel.width < drawer.width &&
    panel.height === drawer.height &&
    panel.y === drawer.y &&
    (panel.x === drawer.x || panel.x + panel.width === drawer.x + drawer.width)
  );
}

function walkAndroidChildren(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  depth: number,
  parentIndex: number | undefined,
  ancestorHittable: boolean,
  ancestorCollection: boolean,
  ancestorAlertPanel: boolean,
  ancestorSystemChrome: boolean,
  ancestorWindowRect: Rect | undefined,
  ancestorClip: Rect | undefined,
  systemBar: Pick<RawSnapshotNode, 'bundleId' | 'systemBar'>,
): void {
  const background = drawerBackground(node, state);
  for (const child of node.children) {
    const start = state.nodes.length;
    walkUiHierarchyNode(
      state,
      child,
      depth + 1,
      parentIndex,
      ancestorHittable,
      ancestorCollection,
      ancestorAlertPanel,
      ancestorSystemChrome,
      ancestorWindowRect,
      ancestorClip,
      systemBar,
    );
    if (child === background) {
      const covered = (state.drawerBackground ??= new Set<number>());
      for (let index = start; index < state.nodes.length; index++) covered.add(index);
    }
    if (state.truncated) return;
  }
}

function appendAndroidSnapshotNode(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  parentIndex: number | undefined,
  systemChrome: boolean,
  effectiveRect: Rect | undefined,
  windowRect: Rect | undefined,
  systemBar: RawSnapshotNode['systemBar'],
  interactionBounds: Rect | undefined,
): number {
  const currentIndex = state.nodes.length;
  // Snapshot filtering removes Compose layout wrappers. Keep depth aligned with
  // the retained parent edge, rather than the source tree's depth: otherwise a
  // fixed sibling that follows scroll content can be re-parented under the last
  // retained row by normalizeSnapshotTree's depth fallback (#1377).
  state.sourceNodes.push(node);
  const rawNode = createAndroidRawSnapshotNode(
    state,
    node,
    parentIndex,
    systemChrome,
    systemBar,
    effectiveRect,
  );
  if (interactionBounds) attachSnapshotNodeInteractionBounds(rawNode, interactionBounds);
  publishAndroidPresentationNode(state, node, rawNode, effectiveRect, windowRect);
  return currentIndex;
}

function createAndroidRawSnapshotNode(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  parentIndex: number | undefined,
  systemChrome: boolean,
  systemBar: RawSnapshotNode['systemBar'],
  effectiveRect: Rect | undefined,
): AndroidRawSnapshotNode {
  const importantForAccessibility = state.options.raw
    ? readAndroidScreenReaderFacts(node)?.important
    : undefined;
  return {
    index: state.nodes.length,
    type:
      node === state.virtualScrollContainer
        ? VIRTUAL_SCROLL_CONTAINER_CLASS_NAME
        : ((state.composeRoleFolds.get(node) ?? node).type ?? undefined),
    label: node.label ?? undefined,
    value: node.value ?? undefined,
    ...node.passiveFacts,
    ...tappableRowCheckedState(state, node),
    ...(importantForAccessibility === undefined ? {} : { importantForAccessibility }),
    identifier: node.identifier ?? undefined,
    bundleId: node.packageName ?? undefined,
    rect: node.rect,
    focused: node.focused,
    visibleToUser: node.visibleToUser,
    hittable: isAgentTarget(node) || undefined,
    depth: compactedAndroidNodeDepth(state.nodes, parentIndex),
    parentIndex,
    ...androidScrollActionHints(state, node, effectiveRect),
    ...(systemChrome ? { systemChrome: true } : {}),
    ...(systemBar ? { systemBar } : {}),
    ...(state.inputMethodWindowNodes.has(node)
      ? { keyboardOwned: true, inputMethodWindow: true as const }
      : {}),
  };
}

const TOGGLE_KINDS: ReadonlySet<string> = new Set(['switch', 'checkbox', 'radio']);

function tappableRowCheckedState(
  state: AndroidSnapshotBuildState,
  row: AndroidNode,
): Pick<RawSnapshotNode, 'checked'> {
  if (!state.options.interactiveOnly || state.options.raw) return {};
  if (!row.clickable || row.passiveFacts.checked !== undefined) return {};
  const [control, ...others] = collectRowToggles(state, row);
  if (!control || others.length > 0) return {};
  if (shouldIncludeAndroidNode(control, state.options, true, false, false, false)) return {};
  return { checked: control.passiveFacts.checked };
}

function collectRowToggles(state: AndroidSnapshotBuildState, row: AndroidNode): AndroidNode[] {
  const toggles: AndroidNode[] = [];
  const pending = [...row.children];
  while (pending.length > 0) {
    state.presentationBudget.check('work');
    const node = pending.pop()!;
    if (state.hidden.has(node) || node.clickable) continue;
    if (
      liesInside(node.rect, row.rect) &&
      TOGGLE_KINDS.has(resolveSnapshotRole({ type: node.type ?? undefined }, 'android'))
    ) {
      toggles.push(node);
    }
    pending.push(...node.children);
  }
  return toggles;
}

function publishAndroidPresentationNode(
  state: AndroidSnapshotBuildState,
  node: AndroidNode,
  rawNode: AndroidRawSnapshotNode,
  effectiveRect: Rect | undefined,
  windowRect: Rect | undefined,
): void {
  const presentationNode = createAndroidSnapshotPresentationNode(
    rawNode,
    effectiveRect,
    !state.options.raw && isAndroidScrollClipNode(node),
    windowRect,
  );
  state.presentationNodes.push(presentationNode);
  state.nodes.push(
    state.options.raw
      ? presentationNode.raw
      : serializeRegularSnapshotPresentationNode(presentationNode),
  );
}

function resolveAndroidSnapshotViewport(
  root: AndroidUiHierarchy,
  budget: AndroidSnapshotPresentationBudget,
): Rect | undefined {
  const windowRects: Rect[] = [];
  const stack = [...root.children];
  while (stack.length > 0) {
    budget.check('work');
    const node = stack.pop()!;
    if (isPositiveFiniteRect(node.windowRect)) windowRects.push(node.windowRect);
    stack.push(...node.children);
  }
  return pickLargestRect(windowRects) ?? undefined;
}

function isAndroidScrollClipNode(node: AndroidNode): boolean {
  return node.scrollable === true && isScrollableType(node.type);
}

function compactedAndroidNodeDepth(
  nodes: AndroidRawSnapshotNode[],
  parentIndex: number | undefined,
): number {
  return parentIndex === undefined ? 0 : (nodes[parentIndex]?.depth ?? -1) + 1;
}

function hasInteractiveDescendant(state: AndroidSnapshotBuildState, node: AndroidNode): boolean {
  const cached = state.interactiveDescendantMemo.get(node);
  if (cached !== undefined) return cached;
  for (const child of node.children) {
    if (
      !state.hidden.has(child) &&
      child.visibleToUser !== false &&
      (isAgentTarget(child) || hasInteractiveDescendant(state, child))
    ) {
      state.interactiveDescendantMemo.set(node, true);
      return true;
    }
  }
  state.interactiveDescendantMemo.set(node, false);
  return false;
}

/**
 * Scroll-action hints (`hiddenContentAbove/Below`) for the presented node, from the helper's
 * can-scroll-* attributes. Derived per projection over the children that projection shows: the
 * overflow estimate that tells a horizontal list from a vertical one must not count children the
 * regular projection hides, and raw must count them all.
 */
function androidScrollActionHints(
  { virtualScrollContainer, hidden }: AndroidSnapshotBuildState,
  node: AndroidNode,
  effectiveRect: Rect | undefined,
): { hiddenContentAbove?: true; hiddenContentBelow?: true } {
  if (node !== virtualScrollContainer && !isVerticalScrollableNode(node, hidden)) return {};
  const [above, below] =
    node === virtualScrollContainer && isVerticalWebScroller(node)
      ? webScrollDirections(node, effectiveRect, hidden)
      : [node.canScrollBackward, node.canScrollForward];
  return {
    ...(above ? { hiddenContentAbove: true as const } : {}),
    ...(below ? { hiddenContentBelow: true as const } : {}),
  };
}

/**
 * Whether web content continues above and below. Reads the vertical actions, because a page at its
 * bottom keeps the forward action while it can still move sideways. A scrolling part that fills the
 * visible page takes the same swipe, and the page moves when that part is at its end, so either one
 * counts.
 */
function webScrollDirections(
  page: AndroidNode,
  visibleRect: Rect | undefined,
  hidden: ReadonlySet<AndroidNode>,
): [above: boolean, below: boolean] {
  const filling = webScrollersInside(page, hidden).filter(
    ({ rect }) => rect && visibleRect && rectContains(rect, visibleRect),
  );
  const scrollers = [page, ...filling];
  return [
    scrollers.some((node) => node.canScrollUp === true),
    scrollers.some((node) => node.canScrollDown === true),
  ];
}

function webScrollersInside(root: AndroidNode, hidden: ReadonlySet<AndroidNode>): AndroidNode[] {
  const inside = root.children.filter((child) => !hidden.has(child));
  for (const node of inside) inside.push(...node.children.filter((child) => !hidden.has(child)));
  return inside.filter(isVerticalWebScroller);
}

const VIRTUAL_SCROLL_CONTAINER_CLASS_NAME = 'android.widget.ScrollView';

function findVirtualScrollContainer(
  tree: AndroidUiHierarchy,
  { hidden, presentationBudget }: AndroidSnapshotBuildState,
): AndroidNode | undefined {
  const lists: AndroidNode[] = [];
  const pages: AndroidNode[] = [];
  // A web page gives its lists a native class, also when they are hidden or only move sideways. Once
  // the helper names a vertical direction in web content, that alone tells which part scrolls.
  const namesWebDirection = webScrollersInside(tree, hidden).length > 0;
  const outside = [...tree.children];
  for (const node of outside) {
    presentationBudget.check('work');
    if (hidden.has(node)) continue;
    if (isVerticalWebScroller(node)) pages.push(node);
    else if (namesWebDirection && hostsWebContent(node)) outside.push(...node.children);
    else if (isVerticalNativeScroller(node, hidden)) return undefined;
    else if (isVerticalComposeScroller(node) && !isFilledByScroller(node, hidden)) lists.push(node);
    else outside.push(...node.children);
  }
  const candidates = lists.length > 0 ? lists : pages;
  const largestRect = pickLargestRect(candidates.flatMap((candidate) => candidate.rect ?? []));
  return candidates.find((candidate) => candidate.rect === largestRect);
}

function isFilledByScroller(list: AndroidNode, hidden: ReadonlySet<AndroidNode>): boolean {
  const inside = [...list.children];
  for (const node of inside) {
    if (hidden.has(node)) continue;
    if (
      (isVerticalComposeScroller(node) || isVerticalNativeScroller(node, hidden)) &&
      list.rect &&
      node.rect &&
      rectContains(node.rect, list.rect)
    ) {
      return true;
    }
    inside.push(...node.children);
  }
  return false;
}

function isVerticalNativeScroller(node: AndroidNode, hidden: ReadonlySet<AndroidNode>): boolean {
  return node.scrollAxis
    ? node.scrollAxis === 'vertical' && isScrollableType(node.type)
    : isVerticalScrollableNode(node, hidden);
}

function isVerticalScrollableNode(node: AndroidNode, hidden: ReadonlySet<AndroidNode>): boolean {
  if (!node.scrollable || !isScrollableType(node.type)) return false;
  const type = `${node.type ?? ''}`.toLowerCase();
  if (type.includes('horizontalscrollview')) return false;
  const overflow = estimateChildOverflow(node, hidden);
  if (overflow && overflow.horizontal > overflow.vertical && overflow.horizontal > 16) {
    return false;
  }
  return true;
}

function estimateChildOverflow(
  node: AndroidNode,
  hidden: ReadonlySet<AndroidNode>,
): { horizontal: number; vertical: number } | null {
  const children = node.children.filter(
    (child) => !hidden.has(child) && child.visibleToUser !== false,
  );
  if (!node.rect || children.length === 0) return null;
  const childRects = children.map((child) => child.rect).filter((rect) => rect !== undefined);
  if (childRects.length === 0) return null;
  const minX = Math.min(...childRects.map((rect) => rect.x));
  const maxX = Math.max(...childRects.map((rect) => rect.x + rect.width));
  const minY = Math.min(...childRects.map((rect) => rect.y));
  const maxY = Math.max(...childRects.map((rect) => rect.y + rect.height));
  return {
    horizontal: Math.max(0, maxX - minX - node.rect.width),
    vertical: Math.max(0, maxY - minY - node.rect.height),
  };
}

function analyzeAndroidTree(root: AndroidNode): AndroidSnapshotAnalysis {
  let rawNodeCount = 0;
  let maxDepth = 0;
  const stack = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop() as AndroidNode;
    rawNodeCount += 1;
    maxDepth = Math.max(maxDepth, node.depth);
    stack.push(...node.children);
  }
  return { rawNodeCount, maxDepth };
}

// Compose's `SemanticsNode.emitFakeNodes` gives a merging node that has a role and children an
// extra childless child, which alone carries the role's legacy class name. That child takes no
// touch and lies inside its parent, which stays a generic `android.view.View`. A native
// `android.view.View` is not a `ViewGroup`, so only a virtual hierarchy gives one children.
const COMPOSE_ROLE_CLASS_NAMES = new Set([
  'android.widget.button',
  'android.widget.checkbox',
  'android.widget.radiobutton',
  'android.widget.spinner',
  'android.widget.numberpicker',
]);

/**
 * Whether a raw hierarchy node of `rawClass` can be the node the regular projection published as
 * `publishedType`: the same class, or a Compose container published with its role node's class.
 */
export function androidRawClassMatchesPublishedType(
  rawClass: string | null,
  publishedType: string,
): boolean {
  if (rawClass === publishedType) return true;
  return (
    rawClass?.toLowerCase() === COMPOSE_CONTAINER_CLASS_NAME &&
    COMPOSE_ROLE_CLASS_NAMES.has(publishedType.toLowerCase())
  );
}

/** Each Compose container the regular projection publishes with its role node's class. */
function collectComposeRoleFolds(
  root: AndroidUiHierarchy,
  presentationBudget?: AndroidSnapshotPresentationBudget,
): ReadonlyMap<AndroidNode, AndroidNode> {
  const folds = new Map<AndroidNode, AndroidNode>();
  const visit = (node: AndroidNode): void => {
    presentationBudget?.check('work');
    const roleNode = composeRoleNodeOf(node);
    if (roleNode) folds.set(node, roleNode);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return folds;
}

function composeRoleNodeOf(node: AndroidNode): AndroidNode | undefined {
  if (!isAgentTarget(node) || node.type?.toLowerCase() !== COMPOSE_CONTAINER_CLASS_NAME) {
    return undefined;
  }
  return node.children.find((child) => isComposeRoleNode(child, node));
}

function isComposeRoleNode(child: AndroidNode, parent: AndroidNode): boolean {
  return (
    COMPOSE_ROLE_CLASS_NAMES.has(child.type?.toLowerCase() ?? '') &&
    child.children.length === 0 &&
    child.visibleToUser !== false &&
    !isAgentTarget(child) &&
    !child.label &&
    !child.identifier &&
    liesInside(child.rect, parent.rect)
  );
}

function liesInside(inner: Rect | undefined, outer: Rect | undefined): boolean {
  return isPositiveFiniteRect(inner) && outer !== undefined && rectContains(outer, inner);
}
