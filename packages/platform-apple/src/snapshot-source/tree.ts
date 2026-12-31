import { interpretIosNode } from '@agent-device/capture-kit/ios-node-interpretation';
import {
  isGeometricallyActionable,
  isPositiveFiniteRect,
  isRectVisibleInViewport,
} from '@agent-device/kernel/rect';
import type { Point, RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import type { IosViewportEvidence } from '@agent-device/contracts/ios-snapshot';
import { snapshotSourceError } from './errors.ts';
import { isQuarterTurnedWindowFrame } from './window-coordinate-space.ts';
import type { SnapshotSourceDecodedTree, SnapshotSourceLimits } from './types.ts';
import { isRecord } from './protocol.ts';

// fallow-ignore-next-line code-duplication
const ATTRIBUTE = Object.freeze({
  elementType: 'XC_kAXXCAttributeElementType',
  elementBaseType: 'XC_kAXXCAttributeElementBaseType',
  label: 'XC_kAXXCAttributeLabel',
  value: 'XC_kAXXCAttributeValue',
  placeholder: 'XC_kAXXCAttributePlaceholderValue',
  identifier: 'XC_kAXXCAttributeIdentifier',
  frame: 'XC_kAXXCAttributeFrame',
  automationType: 'XC_kAXXCAttributeAutomationType',
  traits: 'XC_kAXXCAttributeTraits',
  userInteractionEnabled: 'XC_kAXXCAttributeIsUserInteractionEnabled',
  visiblePoint: 'XC_kAXXCAttributeVisiblePoint',
  sharingPid: 'sharingPid',
  filesPid: 'filesPid',
  pickerPid: 'pickerPid',
  webContentPid: 'webContentPid',
  webScreenCoordinates: 'webScreenCoordinates',
  customActions: 'XC_kAXXCAttributeCustomActions',
  children: 'XC_kAXXCAttributeChildren',
});

/**
 * The bridge's half of the element-type names both iOS producers publish, indexed by the raw value the
 * SDK numbers each type with. `contracts/fixtures/ios-element-type-names.json` holds the same rows, and
 * the XCTest runner mirrors them in `elementTypeNamesByRawValue`
 * (`apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+Snapshot.swift`), so one node
 * carries one `type` whichever producer served it (#4657). `tree.test.ts` re-derives every index from
 * this array against that table.
 */
const ELEMENT_TYPE_NAMES: readonly string[] = [
  'Other',
  'Other',
  'Application',
  'Group',
  'Window',
  'Sheet',
  'Drawer',
  'Alert',
  'Dialog',
  'Button',
  'RadioButton',
  'RadioGroup',
  'CheckBox',
  'DisclosureTriangle',
  'PopUpButton',
  'ComboBox',
  'MenuButton',
  'ToolbarButton',
  'Popover',
  'Keyboard',
  'Key',
  'NavigationBar',
  'TabBar',
  'TabGroup',
  'Toolbar',
  'StatusBar',
  'Table',
  'TableRow',
  'TableColumn',
  'Outline',
  'OutlineRow',
  'Browser',
  'CollectionView',
  'Slider',
  'PageIndicator',
  'ProgressIndicator',
  'ActivityIndicator',
  'SegmentedControl',
  'Picker',
  'PickerWheel',
  'Switch',
  'Toggle',
  'Link',
  'Image',
  'Icon',
  'SearchField',
  'ScrollView',
  'ScrollBar',
  'StaticText',
  'TextField',
  'SecureTextField',
  'DatePicker',
  'TextView',
  'Menu',
  'MenuItem',
  'MenuBar',
  'MenuBarItem',
  'Map',
  'WebView',
  'IncrementArrow',
  'DecrementArrow',
  'Timeline',
  'RatingIndicator',
  'ValueIndicator',
  'SplitGroup',
  'Splitter',
  'RelevanceIndicator',
  'ColorWell',
  'HelpTag',
  'Matte',
  'DockItem',
  'Ruler',
  'RulerMarker',
  'Grid',
  'LevelIndicator',
  'Cell',
  'LayoutArea',
  'LayoutItem',
  'Handle',
  'Stepper',
  'Tab',
  'TouchBar',
  'StatusItem',
];

const CLASS_PROMOTED_TYPES: Readonly<Record<string, string>> = {
  UIApplication: 'Application',
  UIWindow: 'Window',
};

const NODE_KEYS = new Set<string>(Object.values(ATTRIBUTE));

/**
 * `UIAccessibilityTraitNotEnabled`, the trait UIKit sets on a disabled control. The runner path
 * answers `enabled: false` for the same node, so the bridge derives the fact from this bit.
 */
const NOT_ENABLED_TRAIT = 1n << 8n;

/**
 * The selected-state trait the guest reader reports for a control the app marked selected — the
 * active tab in a tab bar, a chosen segment, a checked row. The runner path answers
 * `selected: true` for the same node, so the bridge derives the fact from this bit. A node that is
 * not selected omits the field, matching the runner, which publishes `selected` only when true.
 */
const SELECTED_TRAIT = 1n << 3n;

/**
 * The private is-editing trait UIKit sets on the text input that holds keyboard focus. XCTest
 * derives `hasKeyboardFocus` from this word, and the runner path answers `focused: true` from that
 * key, so the bridge derives the fact from this bit. Like `selected`, it is published only when set.
 */
const KEYBOARD_FOCUS_TRAIT = 1n << 21n;

/**
 * The private tab-button trait UIKit sets on a tab bar item. XCTest types an element that carries
 * it as a button whatever its automation type, so the runner path answers `Button` for it. The
 * iPadOS floating tab bar draws each item as a collection-view cell (`Cell`) that holds an item
 * view (`Other`), so the bridge derives the type from this bit to match (#3844).
 */
const TAB_BUTTON_TRAIT = 1n << 28n;

/*
 * The traits XCTest types a text input from. A custom-drawn input, such as a Compose Multiplatform
 * text field, reports the automation type of a plain view (`Other`), so the bridge derives the type
 * from these bits for an `Other` to match the runner path.
 */
/** Public search field: an input is a `SearchField`. */
const SEARCH_FIELD_TRAIT = 1n << 10n;
/** Private text entry: the element is a text input. */
const TEXT_ENTRY_TRAIT = 1n << 18n;
/** Private secure text field: an input is a `SecureTextField`. */
const SECURE_TEXT_FIELD_TRAIT = 1n << 24n;
/** Private text area: an input is a `TextView`. */
const TEXT_AREA_TRAIT = 1n << 47n;

/**
 * Two hosts put another process's UI into this one's tree as an `AXRemoteElement`, with the
 * children in that other process:
 *
 * - a WebKit page — Safari's, or a `WKWebView`'s — lives in a WebContent process under the web
 *   view (#2484);
 * - a scene-hosted remote view controller, such as a share or action extension presented over the
 *   host app, lives in the extension's process under a `_UISceneHostingView`.
 *
 * The guest reader snapshots one process, so it delivers that element as a leaf. Such a leaf is
 * opaque when it sits under one of those hosts and its frame reaches the viewport: the content is
 * on screen and the tree does not describe it. A leaf whose frame is zero-area or off screen hosts
 * nothing the capture can miss; one that reports no frame at all is refused, because nothing proves
 * it is empty. Remote elements under any other host are not classified here — no capture has shown
 * one — and content truncated away above the host stays disclosed as truncation, not as a boundary.
 */
const REMOTE_ELEMENT_CLASS = 'AXRemoteElement';
const EMPTY_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };
const WEB_VIEW_TYPE = 'WebView';
const SCENE_HOSTING_VIEW_CLASS = '_UISceneHostingView';

export function decodeSnapshotBridgeTree(
  tree: unknown,
  envelope: Readonly<{ truncated: unknown; refuseShareSheet?: boolean }>,
  limits: SnapshotSourceLimits,
): SnapshotSourceDecodedTree {
  const roots = Array.isArray(tree) ? tree : [tree];
  if (roots.length === 0 || roots.some((root) => !isRecord(root))) {
    throw snapshotSourceError('malformed-tree', 'guest-tree-root-invalid');
  }
  const nodes: RawSnapshotNode[] = [];
  const hostedRemoteLeaves: (Rect | undefined)[] = [];
  let activeScene: HostedScene | undefined;
  let maxTraversalDepth = 0;
  for (const root of roots) {
    visitNode(root, undefined, 0, false);
  }
  if (nodes.length > limits.maxNodes) {
    throw snapshotSourceError('malformed-tree', 'node-limit-exceeded', {
      nodeCount: nodes.length,
      maxNodes: limits.maxNodes,
    });
  }
  if (maxTraversalDepth > limits.maxTraversalDepth) {
    throw snapshotSourceError('malformed-tree', 'traversal-depth-exceeded', {
      maxTraversalDepth,
      maxAllowedDepth: limits.maxTraversalDepth,
    });
  }
  if (typeof envelope.truncated !== 'boolean') {
    throw snapshotSourceError('malformed-tree', 'truncated-invalid');
  }
  if (activeScene) {
    if (envelope.truncated || envelope.refuseShareSheet)
      throw snapshotSourceError('unsupported', 'remote-content-boundary');
    const { pid } = activeScene;
    if (activeScene.kind === 'share') constrainShareControls(nodes, pid, activeScene.overlay);
    else constrainFilesControls(nodes, pid, activeScene.kind);
  }
  const windowRoots = nodes.filter(isWindowRoot);
  const viewport = viewportFromRoot(windowRoots[0]);
  // The runner publishes `hittable` for every node as geometric actionability; the guest hands over no
  // hit-test result, so derive the same fact here from enabled + the node's own frame + the reported
  // viewport. Publishing it on the raw nodes (rather than in the fold) is what lets `snapshot --raw`
  // match the runner too, and it is only claimed once every input the rule needs is established — the
  // reported viewport, with unresolved coordinate-space windows already refused above.
  if (viewport.kind === 'reported') {
    publishDerivedHittability(nodes, viewport.rect);
  }
  return {
    nodes,
    maxTraversalDepth,
    viewport,
    opaqueRemoteElements: hostedRemoteLeaves.filter((rect) => isOpaqueRemoteLeaf(rect, viewport))
      .length,
    unresolvedCoordinateSpaceWindows: countUnresolvedCoordinateSpaceWindows(nodes, viewport),
  };

  function sceneHost(node: RawSnapshotNode, next: HostedScene) {
    const { parentIndex } = node;
    const presentation = parentIndex === undefined ? undefined : nodes[parentIndex];
    const scene =
      presentation?.parentIndex === undefined ? undefined : nodes[presentation.parentIndex];
    const container = scene?.parentIndex === undefined ? undefined : nodes[scene.parentIndex];
    if (
      (next.kind === 'share'
        ? container?.identifier !== 'ShareSheet.RemoteContainerView'
        : container?.role !== 'UIView' || container.identifier) ||
      node.role !== REMOTE_ELEMENT_CLASS ||
      presentation?.role !== '_UIScenePresentationView' ||
      scene?.role !== SCENE_HOSTING_VIEW_CLASS
    )
      throw snapshotSourceError('unsupported', 'remote-content-boundary');
    return scene;
  }
  function attachScene(
    next: HostedScene,
    node: RawSnapshotNode,
    children: unknown[],
  ): RemoteSurface {
    const scene = sceneHost(node, next);
    const root = onlyChild(children);
    const frame = frameFromGuest(root?.[ATTRIBUTE.frame]);
    if (next.kind === 'picker')
      node.rect = pickerFrame(nodes.find(isWindowRoot)?.rect, scene?.rect, node.rect);
    const host = node.rect;
    if (
      !host ||
      !isPositiveFiniteRect(host) ||
      !matchesSceneFrame(frame, host) ||
      root?.[ATTRIBUTE.elementType] !== 'UITransitionView'
    ) {
      throw snapshotSourceError('unsupported', 'remote-content-boundary');
    }
    return {
      pid: next.pid,
      host,
      dx: host.x,
      dy: host.y,
      accepts:
        next.kind === 'picker'
          ? isPickerControl
          : next.kind === 'export'
            ? isFilesControl
            : isShareControl,
    };
  }
  function checkedChildren(value: Record<string, unknown>) {
    for (const key of Object.keys(value)) {
      if (!NODE_KEYS.has(key)) {
        throw snapshotSourceError('malformed-tree', 'node-contains-unknown-field', { key });
      }
    }
    const children = value[ATTRIBUTE.children];
    if (!Array.isArray(children)) {
      throw snapshotSourceError('malformed-tree', 'children-invalid');
    }
    return children;
  }
  function mapRemoteNode(node: RawSnapshotNode, page: RemoteSurface) {
    if (node.role === REMOTE_ELEMENT_CLASS)
      throw snapshotSourceError('unsupported', 'remote-content-boundary');
    node.pid = page.pid;
    if (node.role === 'WKAccessibilityWebPageObject') node.rect = page.host;
    else if (node.rect)
      node.rect = { ...node.rect, x: node.rect.x + page.dx, y: node.rect.y + page.dy };
  }
  function verifyWebHost(node: RawSnapshotNode, page: RemoteSurface | undefined) {
    const { parentIndex } = node;
    const parent = parentIndex === undefined ? undefined : nodes[parentIndex];
    if (
      page ||
      parent?.role !== 'WKContentView' ||
      parent.type !== WEB_VIEW_TYPE ||
      node.role !== REMOTE_ELEMENT_CLASS
    ) {
      throw snapshotSourceError('malformed-tree', 'web-content-invalid');
    }
  }
  function visitNode(
    value: Record<string, unknown>,
    parentIndex: number | undefined,
    depth: number,
    underRemoteHost: boolean,
    page?: RemoteSurface,
  ): void {
    if (nodes.length >= limits.maxNodes) {
      throw snapshotSourceError('malformed-tree', 'node-limit-exceeded', {
        maxNodes: limits.maxNodes,
      });
    }
    const children = checkedChildren(value);
    const index = nodes.length;
    const node = nodeFacts(value, index, parentIndex, depth);
    if (page) mapRemoteNode(node, page);
    if (
      value[ATTRIBUTE.pickerPid] !== undefined ||
      value[ATTRIBUTE.filesPid] !== undefined ||
      value[ATTRIBUTE.sharingPid] !== undefined
    ) {
      const next = hostedScene(value, activeScene, index);
      if (page) throw snapshotSourceError('unsupported', 'remote-content-boundary');
      page = attachScene(next, node, children);
      activeScene = next;
      node.pid = next.pid;
    }
    const pid = value[ATTRIBUTE.webContentPid];
    if (pid !== undefined) {
      verifyWebHost(node, page);
      page = webPage(pid, node.rect, children, value[ATTRIBUTE.webScreenCoordinates] === true);
      node.pid = page.pid;
    }
    if (page && !isActionableInHost(node, page)) node.hittable = false;
    nodes.push(interpretIosNode(node));
    maxTraversalDepth = Math.max(maxTraversalDepth, depth);
    if (isHostedRemoteLeaf(node, children.length, underRemoteHost)) {
      hostedRemoteLeaves.push(node.rect);
    }
    const hostsRemote = underRemoteHost || isRemoteContentHost(node);
    for (const child of children) {
      if (!isRecord(child)) throw snapshotSourceError('malformed-tree', 'child-invalid');
      visitNode(child, index, depth + 1, hostsRemote, page);
    }
  }
}

type HostedScene =
  | { kind: 'share'; pid: number; overlay?: number }
  | { kind: 'picker' | 'export'; pid: number };

function matchesSceneFrame(frame: Rect | undefined | null, host: Rect) {
  return (
    frame &&
    frame.x === 0 &&
    frame.y === 0 &&
    frame.width === host.width &&
    frame.height === host.height
  );
}
function validRemotePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647;
}
function onlyChild(children: unknown) {
  return Array.isArray(children) && children.length === 1 && isRecord(children[0])
    ? children[0]
    : undefined;
}
function hostedScene(
  value: Record<string, unknown>,
  prior: HostedScene | undefined,
  index: number,
): HostedScene {
  const keys = [ATTRIBUTE.pickerPid, ATTRIBUTE.filesPid, ATTRIBUTE.sharingPid].filter(
    (key) => value[key] !== undefined,
  );
  const key = keys[0];
  const pid = key && value[key];
  if (keys.length !== 1 || !validRemotePid(pid))
    throw snapshotSourceError('unsupported', 'remote-content-boundary');
  if (!prior && key === ATTRIBUTE.pickerPid) return { kind: 'picker', pid };
  if (!prior && key === ATTRIBUTE.sharingPid) return { kind: 'share', pid };
  if (prior?.kind === 'share' && prior.overlay === undefined) {
    if (key === ATTRIBUTE.filesPid && prior.pid !== pid) return { kind: 'export', pid };
    if (key === ATTRIBUTE.sharingPid && prior.pid === pid)
      return { kind: 'share', pid, overlay: index };
  }
  throw snapshotSourceError('unsupported', 'remote-content-boundary');
}

// UIKit can report a double-sized leaf. The hosting view, app and remote root
// must still agree in screen points before any child frame is used.
function pickerFrame(
  screen: Rect | undefined,
  host: Rect | undefined,
  leaf: Rect | undefined,
): Rect {
  if (
    !screen ||
    !host ||
    !leaf ||
    screen.x !== 0 ||
    screen.y !== 0 ||
    host.x !== 0 ||
    host.y !== 0 ||
    host.width !== screen.width ||
    host.height !== screen.height ||
    leaf.x !== 0 ||
    leaf.y !== 0 ||
    !(
      (leaf.width === host.width && leaf.height === host.height) ||
      (leaf.width === 2 * host.width && leaf.height === 2 * host.height)
    )
  )
    throw snapshotSourceError('unsupported', 'remote-content-boundary');
  return host;
}

export function isShareDone(node: RawSnapshotNode): boolean {
  return node.role === '_UIButtonBarButton' && node.label === 'Done' && !node.identifier;
}

export function isFilesControl(node: RawSnapshotNode): boolean {
  return (
    (node.role === 'UIAccessibilityBackButtonElement' &&
      node.identifier === 'BackButton' &&
      node.label === 'Browse') ||
    (node.role === '_UIButtonBarButton' && !node.identifier && node.label === 'Cancel')
  );
}

export function isPickerControl(node: RawSnapshotNode) {
  return (
    (node.role === '_UITabButton' &&
      !node.identifier &&
      (node.label === 'Browse' || node.label === 'Recents' || node.label === 'Shared')) ||
    (isFilesControl(node) && node.label === 'Cancel')
  );
}

function inPickerTabs(nodes: RawSnapshotNode[], node: RawSnapshotNode, pid: number) {
  let current: RawSnapshotNode | undefined = node;
  while (current?.pid === pid) {
    if (current.role === 'UITabBar' && current.identifier === 'DOC.browsingModeTabBar') return true;
    current = current.parentIndex === undefined ? undefined : nodes[current.parentIndex];
  }
  return false;
}

function constrainFilesControls(nodes: RawSnapshotNode[], pid: number, kind: 'picker' | 'export') {
  const standalone = kind === 'picker';
  const targets = nodes.filter((n) => n.pid === pid && isFilesControl(n));
  const target = targets.length === 1 ? targets[0] : undefined;
  const bar = target?.parentIndex === undefined ? undefined : nodes[target.parentIndex];
  if (
    !target ||
    bar?.pid !== pid ||
    bar.role !== 'DocumentManagerExecutables.DOCNavigationBar' ||
    bar.identifier !== 'FullDocumentManagerViewControllerNavigationBar' ||
    (standalone
      ? target.label !== 'Cancel' ||
        !nodes.some(
          (n) =>
            n.pid === pid && n.identifier === 'DOC.browsingModeTabBar' && n.role === 'UITabBar',
        )
      : !nodes.some((n) => n.pid === pid && n.identifier === 'DOCPicker.filenameTextField'))
  )
    throw snapshotSourceError('unsupported', 'remote-content-boundary');
  for (const node of nodes) {
    if (
      node !== target &&
      !(
        standalone &&
        node.role === '_UITabButton' &&
        isPickerControl(node) &&
        inPickerTabs(nodes, node, pid)
      )
    )
      node.hittable = false;
  }
}

function coversScreen(host: Rect | undefined, screen: Rect | undefined) {
  return (
    host &&
    screen &&
    host.x === screen.x &&
    host.y === screen.y &&
    host.width === screen.width &&
    host.height === screen.height
  );
}
function shareDoneButton(
  nodes: RawSnapshotNode[],
  pid: number,
  overlay: number | undefined,
  done: RawSnapshotNode[],
) {
  // More presents a second scene while the original actions remain in the tree.
  const host = overlay === undefined ? undefined : nodes[overlay]?.rect;
  const screen = nodes.find(isWindowRoot)?.rect;
  const button = done.length === 1 ? done[0] : undefined;
  const bar = button?.parentIndex === undefined ? undefined : nodes[button.parentIndex];
  const panel = bar?.parentIndex === undefined ? undefined : nodes[bar.parentIndex];
  if (
    overlay === undefined ||
    !coversScreen(host, screen) ||
    !button ||
    bar?.role !== 'UINavigationBar' ||
    bar.identifier !== 'Apps' ||
    panel?.role !== 'UILayoutContainerView' ||
    panel.identifier !== 'ShareSheet.EditAppsView' ||
    panel.pid !== pid ||
    panel.index <= overlay
  )
    throw snapshotSourceError('unsupported', 'remote-content-boundary');
  return button;
}
function constrainShareControls(
  nodes: RawSnapshotNode[],
  pid: number,
  overlay: number | undefined,
) {
  const done = nodes.filter((n) => n.pid === pid && isShareDone(n));
  if (overlay !== undefined || done.length) {
    const button = shareDoneButton(nodes, pid, overlay, done);
    for (const node of nodes) if (node !== button) node.hittable = false;
    return;
  }
  constrainShareDestinations(nodes, pid);
}
function constrainShareDestinations(nodes: RawSnapshotNode[], pid: number) {
  // App destinations use the same cell class. Only the unique trailing More cell navigates.
  const apps = nodes.filter((n) => n.pid === pid && isShareApp(n));
  const more = apps.filter((n) => n.label === 'More');
  const navigation = more.length === 1 && more[0] === apps.at(-1) ? more[0] : undefined;
  for (const node of nodes) {
    if (node.pid !== pid) {
      if (node.pid || !isShareDismiss(node)) node.hittable = false;
      continue;
    }
    if (node !== navigation && isShareApp(node)) node.hittable = false;
  }
}

function isShareApp(node: RawSnapshotNode): boolean {
  return node.role === 'UIShareGroupActivityCell' && node.identifier === 'shareCell';
}

export function isShareControl(node: RawSnapshotNode): boolean {
  if (isShareDone(node)) return true;
  if (isShareApp(node)) return node.label === 'More';
  return (
    node.role === 'UIActivityActionHorizontalCell' &&
    node.identifier === 'actionGroupCell' &&
    (node.label === 'Copy' || node.label === 'Save to Files')
  );
}

export function isShareDismiss(node: RawSnapshotNode): boolean {
  return node.role === '_UIPopoverDimmingView' && node.identifier === 'PopoverDismissRegion';
}

export function isWebPressTarget(node: Pick<RawSnapshotNode, 'type' | 'role' | 'label'>): boolean {
  return (
    node.role === 'WebAccessibilityObjectWrapper' &&
    (node.type === 'Button' ||
      node.type === 'Link' ||
      ((node.type === 'TextField' || node.type === 'SecureTextField' || node.type === 'TextView') &&
        !!node.label?.trim()))
  );
}

type RemoteSurface = Readonly<{
  pid: number;
  host: Rect;
  dx: number;
  dy: number;
  accepts: (node: RawSnapshotNode) => boolean;
}>;

// Host geometry can rule a control out. Only the app viewport can establish hittability.
function isActionableInHost(node: RawSnapshotNode, page: RemoteSurface): boolean {
  return (
    page.accepts(node) && isGeometricallyActionable(node.enabled !== false, node.rect, page.host)
  );
}

// The WebKit page object stays local. Its first wrapper and descendants can switch
// to screen coordinates after a hit test. Accept only a measured viewport in either space.
function matchesWebOrigin(screen: boolean, frame: Rect, host: Rect) {
  return screen || (frame.x === 0 && frame.y === 0) || (frame.x === host.x && frame.y === host.y);
}
function webPage(
  pid: unknown,
  host: Rect | undefined,
  children: unknown[],
  screen: boolean,
): RemoteSurface {
  const page = onlyChild(children);
  const wrapper = onlyChild(page?.[ATTRIBUTE.children]);
  const frame = frameFromGuest(wrapper?.[ATTRIBUTE.frame]);
  if (
    !validRemotePid(pid) ||
    page?.[ATTRIBUTE.elementType] !== 'WKAccessibilityWebPageObject' ||
    wrapper?.[ATTRIBUTE.elementType] !== 'WebAccessibilityObjectWrapper' ||
    !host ||
    !isPositiveFiniteRect(host) ||
    !frame ||
    frame.width !== host.width ||
    frame.height !== host.height ||
    !matchesWebOrigin(screen, frame, host)
  ) {
    throw snapshotSourceError('unsupported', 'remote-content-boundary');
  }
  return {
    pid,
    host,
    accepts: isWebPressTarget,
    dx: screen ? 0 : host.x - frame.x,
    dy: screen ? 0 : host.y - frame.y,
  };
}

// fallow-ignore-next-line complexity
function nodeFacts(
  value: Record<string, unknown>,
  index: number,
  parentIndex: number | undefined,
  depth: number,
): RawSnapshotNode {
  const actions = value[ATTRIBUTE.customActions];
  if (
    actions !== undefined &&
    (!Array.isArray(actions) || !actions.every((item) => typeof item === 'string' && item.length))
  ) {
    throw snapshotSourceError('malformed-tree', 'custom-actions-invalid');
  }
  const elementClass = optionalString(value[ATTRIBUTE.elementType]);
  const baseClass = optionalString(value[ATTRIBUTE.elementBaseType]);
  const automationType = optionalInteger(value[ATTRIBUTE.automationType]);
  const frame = frameFromGuest(value[ATTRIBUTE.frame]);
  const traits = traitsFromGuest(value[ATTRIBUTE.traits]);
  const enabled = traits === undefined ? undefined : (traits & NOT_ENABLED_TRAIT) === 0n;
  // Publishes `selected: true` only when the selected bit is set and omits it otherwise — the same
  // shape the XCTest tree produces, so a `selected:` selector cannot tell the producers apart.
  const selected = traits === undefined || (traits & SELECTED_TRAIT) === 0n ? undefined : true;
  const focused = traits === undefined || (traits & KEYBOARD_FOCUS_TRAIT) === 0n ? undefined : true;
  const userInteractionEnabled = optionalBoolean(value[ATTRIBUTE.userInteractionEnabled]);
  const visiblePoint = pointFromGuest(value[ATTRIBUTE.visiblePoint]);
  // Trimmed like the runner's `placeholderText`: a whitespace placeholder is no placeholder.
  const placeholder = optionalString(value[ATTRIBUTE.placeholder])?.trim();
  return {
    index,
    ...(actions?.length ? { actions } : {}),
    ...(parentIndex === undefined ? {} : { parentIndex }),
    ...(elementTypeName(elementClass, automationType, traits)
      ? { type: elementTypeName(elementClass, automationType, traits) }
      : {}),
    ...(elementClass ? { role: elementClass } : {}),
    ...(baseClass && baseClass !== elementClass ? { subrole: baseClass } : {}),
    ...(optionalString(value[ATTRIBUTE.label])
      ? { label: optionalString(value[ATTRIBUTE.label]) }
      : {}),
    ...(optionalScalar(value[ATTRIBUTE.value])
      ? { value: optionalScalar(value[ATTRIBUTE.value]) }
      : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(optionalString(value[ATTRIBUTE.identifier])
      ? { identifier: optionalString(value[ATTRIBUTE.identifier]) }
      : {}),
    ...(frame ? { rect: frame } : {}),
    ...(enabled === undefined ? {} : { enabled }),
    ...(selected === undefined ? {} : { selected }),
    ...(focused === undefined ? {} : { focused }),
    ...(userInteractionEnabled === undefined ? {} : { userInteractionEnabled }),
    ...(visiblePoint === undefined ? {} : { visiblePoint }),
    depth,
  };
}

function elementTypeName(
  elementClass: string | undefined,
  automationType: number | undefined,
  traits: bigint | undefined,
): string | undefined {
  if (elementClass !== undefined && CLASS_PROMOTED_TYPES[elementClass]) {
    return CLASS_PROMOTED_TYPES[elementClass];
  }
  if (traits !== undefined && (traits & TAB_BUTTON_TRAIT) !== 0n) return 'Button';
  if (elementClass !== undefined && ELEMENT_TYPE_NAMES.includes(elementClass)) {
    return elementClass;
  }
  const automationTypeName =
    automationType === undefined ? undefined : (ELEMENT_TYPE_NAMES[automationType] ?? 'Other');
  if (automationTypeName !== undefined && automationTypeName !== 'Other') return automationTypeName;
  return textEntryTypeName(traits) ?? automationTypeName;
}

function textEntryTypeName(traits: bigint | undefined): string | undefined {
  if (traits === undefined || (traits & TEXT_ENTRY_TRAIT) === 0n) return undefined;
  if ((traits & SECURE_TEXT_FIELD_TRAIT) !== 0n) return 'SecureTextField';
  if ((traits & SEARCH_FIELD_TRAIT) !== 0n) return 'SearchField';
  return (traits & TEXT_AREA_TRAIT) !== 0n ? 'TextView' : 'TextField';
}

function isRemoteContentHost(node: RawSnapshotNode): boolean {
  return node.type === WEB_VIEW_TYPE || node.role === SCENE_HOSTING_VIEW_CLASS;
}

function isHostedRemoteLeaf(
  node: RawSnapshotNode,
  childCount: number,
  underRemoteHost: boolean,
): boolean {
  return underRemoteHost && node.role === REMOTE_ELEMENT_CLASS && childCount === 0;
}

function isOpaqueRemoteLeaf(rect: Rect | undefined, viewport: IosViewportEvidence): boolean {
  if (rect === undefined) return true;
  if (!isPositiveFiniteRect(rect)) return false;
  return viewport.kind !== 'reported' || isRectVisibleInViewport(rect, viewport.rect);
}

function frameFromGuest(value: unknown): Rect | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw snapshotSourceError('malformed-tree', 'frame-invalid');
  const numbers = ['X', 'Y', 'Width', 'Height'].map((key) => value[key]);
  if (!numbers.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
    throw snapshotSourceError('malformed-tree', 'frame-invalid');
  }
  const [x, y, width, height] = numbers as [number, number, number, number];
  if (width < 0 || height < 0) throw snapshotSourceError('malformed-tree', 'frame-invalid');
  return { x, y, width, height };
}

function pointFromGuest(value: unknown): Point | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw snapshotSourceError('malformed-tree', 'visible-point-invalid');
  const x = value.X;
  const y = value.Y;
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y)
  ) {
    throw snapshotSourceError('malformed-tree', 'visible-point-invalid');
  }
  return { x, y };
}

function viewportFromRoot(root: RawSnapshotNode | undefined): IosViewportEvidence {
  if (!root || !isWindowRoot(root)) {
    return { kind: 'missing', reason: 'not-provided' };
  }
  if (isPositiveFiniteRect(root.rect)) return { kind: 'reported', rect: root.rect };
  return { kind: 'missing', reason: root.rect ? 'invalid' : 'not-provided' };
}

function isWindowRoot(node: RawSnapshotNode): boolean {
  return node.type === 'Application' || node.type === 'Window';
}

/**
 * Stamp geometric actionability onto every decoded node, mirroring the XCTest runner's Swift rule
 * (`parentIndex != nil && isGeometricallyActionable(enabled, frame, viewport)`). A root, a disabled
 * node, or one whose frame center falls outside the viewport is published `hittable: false`; the
 * fold's `available` branch then intersects this with the clipped-frame test exactly as it does for
 * the runner, so the two producers cannot be told apart.
 */
function publishDerivedHittability(nodes: RawSnapshotNode[], viewport: Rect): void {
  for (const node of nodes) {
    node.hittable =
      node.hittable !== false &&
      node.parentIndex !== undefined &&
      isGeometricallyActionable(node.enabled !== false, node.rect, viewport);
  }
}

/**
 * Surface hosts reporting their subtree in a space this capture cannot name.
 *
 * The reader hands over the app's windows as siblings under the app root, and the first of them is
 * the app's own frame. A surface host whose box is that frame quarter-turned is hosted in the device's
 * native space and every rect under it arrives turned with it (#2612); rotating it back needs the
 * app's interface orientation, which the reader's attribute set does not carry. Only a host declares a
 * space — the window, or the surface directly under it where the turn actually shows up — because a
 * deep node reporting large bounds is content, not a hosted surface. The count is a refusal signal
 * rather than a repair: the route serves the capture from the runner, which reads the orientation and
 * publishes one space. Detection is deliberately symmetric — reading the turned surface as the app
 * frame flags the app's own window instead — so an unexpected window order still refuses rather than
 * publishing half a screen.
 */
function countUnresolvedCoordinateSpaceWindows(
  nodes: readonly RawSnapshotNode[],
  viewport: IosViewportEvidence,
): number {
  if (viewport.kind !== 'reported') return 0;
  return nodes.filter(
    (node) =>
      isSurfaceHost(node, nodes) &&
      isQuarterTurnedWindowFrame(node.rect ?? EMPTY_RECT, viewport.rect),
  ).length;
}

/** The window itself, or the surface directly under it: where a hosted surface's box appears. */
function isSurfaceHost(node: RawSnapshotNode, nodes: readonly RawSnapshotNode[]): boolean {
  if (isWindowRoot(node)) return true;
  return node.parentIndex === undefined ? false : isWindowRoot(nodes[node.parentIndex] ?? node);
}

// fallow-ignore-next-line code-duplication
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalScalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value !== undefined && value !== null) {
    throw snapshotSourceError('malformed-tree', 'scalar-invalid');
  }
  return undefined;
}

/**
 * The guest sends the uint64 traits word as a decimal string so no bit is lost to a double. One
 * parse feeds every trait fact the tree publishes — `enabled`, `selected`, and `focused` — so a malformed word
 * fails the same way no matter which fact is read.
 */
function traitsFromGuest(value: unknown): bigint | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) {
    throw snapshotSourceError('malformed-tree', 'traits-invalid');
  }
  return BigInt(value);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw snapshotSourceError('malformed-tree', 'user-interaction-invalid');
  }
  return value;
}

function optionalInteger(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value))
    throw snapshotSourceError('malformed-tree', 'automation-type-invalid');
  return value as number;
}
