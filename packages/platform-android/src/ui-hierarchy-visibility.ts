import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import type { AndroidSnapshotPresentationBudget } from './snapshot-presentation.ts';
import {
  ANDROID_WINDOW_TYPE_APPLICATION,
  type AndroidNode,
  type AndroidUiHierarchy,
} from './ui-hierarchy-node.ts';

const ANDROID_WEB_VIEW_CLASS_NAME = 'android.webkit.WebView';

/**
 * What the regular Android projection hides before daemon publication: invisible subtrees
 * and stale application windows. Occlusion is deliberately absent from this boundary;
 * `buildSnapshotState` owns covered-state annotation uniformly for every Android API level.
 */
export function collectAndroidHiddenNodes(
  root: AndroidUiHierarchy,
  presentationBudget?: AndroidSnapshotPresentationBudget,
): ReadonlySet<AndroidNode> {
  const hidden = new Set<AndroidNode>();
  collectInvisibleSubtrees(root, hidden, presentationBudget);
  collectInactiveApplicationWindows(root, hidden, presentationBudget);
  return hidden;
}

/**
 * Returns whether `node` has an on-screen descendant. An invisible native view hides its whole
 * subtree. In a WebView, a panel that is off screen can have a child that is on screen, so an
 * invisible web node hides its subtree only when nothing below it is on screen.
 */
function collectInvisibleSubtrees(
  node: AndroidNode,
  hidden: Set<AndroidNode>,
  presentationBudget?: AndroidSnapshotPresentationBudget,
  insideWebView: boolean = false,
): boolean {
  const isWebContent = insideWebView || node.type === ANDROID_WEB_VIEW_CLASS_NAME;
  let hasVisibleDescendant = false;
  for (const child of node.children) {
    presentationBudget?.check('work');
    if (child.visibleToUser === false && !isWebContent) {
      hidden.add(child);
      continue;
    }
    const showsContent = collectInvisibleSubtrees(child, hidden, presentationBudget, isWebContent);
    if (child.visibleToUser === false && !showsContent) {
      hidden.add(child);
      continue;
    }
    hasVisibleDescendant ||=
      showsContent || (child.visibleToUser === true && isPositiveFiniteRect(child.rect));
  }
  return hasVisibleDescendant;
}

/** The children of `node` this projection still shows, in document order. */
function retainedChildren(
  node: AndroidNode,
  hidden: ReadonlySet<AndroidNode>,
  presentationBudget?: AndroidSnapshotPresentationBudget,
): AndroidNode[] {
  presentationBudget?.check('work');
  return node.children.filter((child) => !hidden.has(child) && child.visibleToUser !== false);
}

function collectInactiveApplicationWindows(
  root: AndroidUiHierarchy,
  hidden: Set<AndroidNode>,
  presentationBudget?: AndroidSnapshotPresentationBudget,
): void {
  const windows = retainedChildren(root, hidden, presentationBudget).filter(isAndroidWindowRoot);
  if (windows.length < 2) return;

  // Android can keep stale application windows in the accessibility tree after drawer and
  // navigation transitions. Keep dialogs/system windows, but expose only the foreground
  // application layer and the windows above it, so agents do not act on content that is hidden
  // from users. A popup that does not take focus sits above that layer but is never active or
  // focused.
  const foregroundApplicationWindows = windows.filter(
    (window) => isAndroidApplicationWindow(window) && isAndroidForegroundWindow(window),
  );
  if (foregroundApplicationWindows.length === 0) return;
  const foregroundLayer = highestAndroidWindowLayer(foregroundApplicationWindows);

  for (const window of retainedChildren(root, hidden, presentationBudget)) {
    presentationBudget?.check('work');
    if (!isAndroidApplicationWindow(window)) continue;
    const keep =
      (foregroundLayer !== undefined &&
        window.windowLayer !== undefined &&
        window.windowLayer > foregroundLayer) ||
      (isAndroidForegroundWindow(window) &&
        (foregroundLayer === undefined || window.windowLayer === foregroundLayer));
    if (!keep) hidden.add(window);
  }
}

function highestAndroidWindowLayer(windows: AndroidNode[]): number | undefined {
  const layers = windows
    .map((window) => window.windowLayer)
    .filter((layer): layer is number => layer !== undefined);
  return layers.length > 0 ? Math.max(...layers) : undefined;
}

function isAndroidWindowRoot(node: AndroidNode): boolean {
  return node.windowIndex !== undefined || node.windowType !== undefined;
}

function isAndroidApplicationWindow(node: AndroidNode): boolean {
  return node.windowType === ANDROID_WINDOW_TYPE_APPLICATION;
}

/** A window the user is in: active or focused. Shared with the snapshot header's foreground app. */
export function isAndroidForegroundWindow(
  node: Pick<AndroidNode, 'windowActive' | 'windowFocused'>,
): boolean {
  return node.windowActive === true || node.windowFocused === true;
}
