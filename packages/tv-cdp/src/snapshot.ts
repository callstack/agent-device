import type { CoveringNodeEvidence } from '@agent-device/capture-kit/snapshot-occlusion';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';

const MAX_NODES = 1500;

// Runs in the TV's Chromium, which can be years old: plain ES5-style code only. Rects stay in CSS
// px, the space Input.dispatchMouseEvent takes, so a tap on a node's centre lands on it.
export const SNAPSHOT_EXPRESSION = `(function () {
  var MAX = ${MAX_NODES};
  var INTERACTIVE = { A: 1, BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1 };
  var TEXT_INPUT = { text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1, number: 1 };
  // ARIA has no mixed state for these roles, so Chromium's accessibility tree reads mixed as false.
  var NO_MIXED = { radio: 1, menuitemradio: 1, switch: 1 };
  var nodes = [];
  var covers = {};
  var nodeIndexes = new WeakMap();
  var hits = [];
  var truncated = false;
  var focused = document.activeElement;

  function ownText(el) {
    var text = '';
    for (var i = 0; i < el.childNodes.length; i++) {
      var child = el.childNodes[i];
      if (child.nodeType === 3) text += child.nodeValue;
    }
    return text.replace(/\\s+/g, ' ').trim();
  }

  // Ancestors that clip their overflow narrow the box a descendant can show in. Body overflow
  // applies to the viewport instead, so a collapsed body box must not clip.
  function clipTo(el, clip, style, rect) {
    if (el === document.body) return clip;
    var next = { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom };
    if (style.overflowX !== 'visible') { next.left = Math.max(next.left, rect.left); next.right = Math.min(next.right, rect.right); }
    if (style.overflowY !== 'visible') { next.top = Math.max(next.top, rect.top); next.bottom = Math.min(next.bottom, rect.bottom); }
    return next;
  }

  function isInteractive(el) {
    var tabIndex = el.getAttribute('tabindex');
    return !!INTERACTIVE[el.tagName] || (tabIndex !== null && Number(tabIndex) >= 0);
  }

  function labelOf(el) {
    return el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title');
  }

  // Chromium's accessibility tree ignores aria-checked on a native checkbox or radio.
  function checkedOf(el, inputType) {
    if (inputType === 'checkbox' && el.indeterminate) return 'mixed';
    if (inputType === 'checkbox' || inputType === 'radio') return el.checked;
    var checked = el.getAttribute('aria-checked');
    if (checked === 'mixed') return NO_MIXED[el.getAttribute('role')] ? false : 'mixed';
    if (checked === 'true' || checked === 'false') return checked === 'true';
  }

  function isSelected(el) {
    return el.tagName === 'OPTION' ? el.selected : el.getAttribute('aria-selected') === 'true';
  }

  // A tap lands on whatever the page hit-tests at a node's centre, which can be an element on top.
  function coverOf(el, rect, index) {
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
    var hit = document.elementFromPoint(x, y);
    if (!hit || hit === el || el.contains(hit)) return null;
    for (var cover = hit; cover && cover !== document.body; cover = cover.parentElement) {
      var label = labelOf(cover) || ownText(cover);
      if (label || isInteractive(cover)) {
        hits.push({ target: index, element: cover });
        var r = cover.getBoundingClientRect();
        return {
          type: cover.getAttribute('role') || cover.tagName.toLowerCase(),
          label: label || undefined,
          rect: { x: r.left, y: r.top, width: r.width, height: r.height }
        };
      }
    }
    return true;
  }

  function visible(style, rect, clip, faded) {
    if (faded || rect.width <= 0 || rect.height <= 0) return false;
    if (rect.bottom <= clip.top || rect.right <= clip.left || rect.top >= clip.bottom || rect.left >= clip.right) return false;
    return style.visibility !== 'hidden';
  }

  function walk(el, parentIndex, depth, clip, faded) {
    if (nodes.length >= MAX) { truncated = true; return; }
    var rect = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    if (style.display === 'none') return;
    faded = faded || style.opacity === '0';
    if (style.position === 'fixed') clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    var role = el.getAttribute('role');
    var interactive = isInteractive(el);
    var ariaLabel = labelOf(el);
    var text = ownText(el);
    var keep = visible(style, rect, clip, faded) && (interactive || !!role || !!ariaLabel || !!text);
    var index = parentIndex;
    if (keep) {
      index = nodes.length;
      nodeIndexes.set(el, index);
      var label = ariaLabel || text ||
        (interactive ? (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : '');
      var inputType = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      var editable = !!TEXT_INPUT[inputType] || el.tagName === 'TEXTAREA' || el.isContentEditable;
      var node = {
        index: index,
        type: el.tagName.toLowerCase(),
        rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        depth: depth,
        focused: el === focused,
        hittable: interactive,
        enabled: !el.disabled && el.getAttribute('aria-disabled') !== 'true',
        visibleToUser: true
      };
      if (parentIndex >= 0) node.parentIndex = parentIndex;
      if (role) node.role = role;
      if (label) node.label = label;
      if (el.id || el.getAttribute('data-testid')) node.identifier = el.getAttribute('data-testid') || el.id;
      if (editable) { node.editable = true; node.placeholder = el.getAttribute('placeholder') || undefined; }
      if (inputType === 'password') node.password = true;
      else if (editable && el.value !== undefined) node.value = el.value;
      if (isSelected(el)) node.selected = true;
      var checked = checkedOf(el, inputType);
      if (checked !== undefined) node.checked = checked;
      if (interactive) {
        var cover = coverOf(el, rect, index);
        if (cover) covers[index] = cover;
      }
      nodes.push(node);
      depth++;
    }
    var childClip = clipTo(el, clip, style, rect);
    for (var i = 0; i < el.children.length; i++) walk(el.children[i], index, depth, childClip, faded);
  }

  if (document.body) walk(document.body, -1, 0, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, false);
  // A later sibling can cover an earlier one. Resolve hits after the walk has indexed both.
  hits.forEach(function (hit) {
    var index = nodeIndexes.get(hit.element);
    if (index !== undefined) covers[hit.target].index = index;
  });
  var visual = window.visualViewport;
  var pageScale = visual && visual.offsetLeft === 0 && visual.offsetTop === 0 ? visual.scale : null;
  return {
    nodes: nodes,
    covers: covers,
    truncated: truncated,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight },
    pageScale: pageScale
  };
})()`;

export type SnapshotCapture = Readonly<{
  nodes: RawSnapshotNode[];
  /** By node index: what a tap at an interactive node's centre would land on instead of it. */
  covers: Readonly<Record<number, true | CoveringNodeEvidence>>;
  truncated: boolean;
  title: string;
  /** The layout viewport, the box the rects are measured in. */
  viewport: Readonly<{ width: number; height: number }>;
  /**
   * `visualViewport.scale`, or null where the page's Chromium predates the API or the visual
   * viewport is panned away from the layout viewport's origin.
   */
  pageScale: number | null;
}>;
