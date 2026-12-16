// The launch ribbon as one HTML string: markup, style and script. LaunchRibbon.astro renders it
// on the landing and docs pages, and scripts/build-depgraph.mjs injects it into /depgraph/, so
// every page shares one end date and one dismissal key. Copy comes from content.ts `ribbon`.
//
// The ribbon ships hidden and shows only after the script finds it unexpired and undismissed,
// so it never paints without JavaScript or before the check. The script checks again on
// `pageshow` (back-forward cache), when the tab becomes visible, and at the end time.
// Classes are prefixed and the element is a div, so host page styles for `aside` or plain
// elements cannot restyle it.
import { ribbon } from './content.ts';

const storageKey = `ribbon-dismissed:${ribbon.id}`;

/** False once the end date has passed: a build after it leaves the ribbon out. */
export function ribbonLive(now = Date.now()): boolean {
  return now <= Date.parse(ribbon.endsAt);
}

const escape = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const css = `
.ad-ribbon[hidden] { display: none; }
.ad-ribbon:not([hidden]) {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-height: 2.5rem;
  padding: 0.5rem 3rem;
  background: var(--accent);
  color: #0a0a0a;
  font: 400 0.875rem/1.4 'Switzer', Arial, sans-serif;
}
.ad-ribbon-text { margin: 0; text-align: center; text-wrap: balance; }
.ad-ribbon-text strong { font-weight: 500; }
.ad-ribbon-link {
  margin-inline-start: 0.5rem;
  color: inherit;
  font-family: 'Geist Mono', ui-monospace, monospace;
  font-size: 0.75rem;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  text-decoration: underline;
  text-underline-offset: 0.2em;
  white-space: nowrap;
}
.ad-ribbon-link span { display: inline-block; }
@media (prefers-reduced-motion: no-preference) {
  .ad-ribbon-link span { animation: ad-ribbon-nudge 700ms ease-in-out 600ms 2; }
  @keyframes ad-ribbon-nudge { 50% { transform: translateX(0.25rem); } }
}
.ad-ribbon-link:hover { text-decoration-thickness: 2px; }
.ad-ribbon-close {
  position: absolute;
  top: 50%;
  right: 0.5rem;
  display: grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  transform: translateY(-50%);
}
.ad-ribbon-close:hover { background: rgb(10 10 10 / 0.12); }
.ad-ribbon-link:focus-visible { outline: 2px solid #0a0a0a; outline-offset: 2px; }
/* Inset, so the ring stays inside the viewport at the right edge. */
.ad-ribbon-close:focus-visible { outline: 2px solid #0a0a0a; outline-offset: -2px; }
@media (max-width: 30rem) {
  .ad-ribbon:not([hidden]) { justify-content: flex-start; padding-inline: 1rem 2.75rem; }
  .ad-ribbon-text { text-align: start; }
  .ad-ribbon-link { display: block; width: fit-content; margin: 0.25rem 0 0; }
}
`;

// Plain browser JavaScript, run where it stands, right after the ribbon element.
const script = `(() => {
  const el = document.currentScript && document.currentScript.previousElementSibling;
  if (!el || !el.hasAttribute('data-ribbon')) return;
  const key = el.dataset.key;
  const ends = Date.parse(el.dataset.ends);
  let closed = false;
  let timer;
  const stored = () => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  };
  const update = () => {
    clearTimeout(timer);
    const left = ends - Date.now();
    el.hidden = closed || left <= 0 || stored();
    // setTimeout fires at once past 2^31-1 ms, so a longer wait checks again at that point.
    if (!el.hidden) timer = setTimeout(update, Math.min(left, 2147483647));
  };
  el.querySelector('.ad-ribbon-close').addEventListener('click', () => {
    closed = true;
    try {
      localStorage.setItem(key, '1');
    } catch {}
    // Keyboard focus continues with the next control after the ribbon, without scrolling.
    const hadFocus = el.contains(document.activeElement);
    const next = hadFocus
      ? [...document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
          .find((n) => !el.contains(n) && el.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING && n.getClientRects().length > 0)
      : null;
    update();
    if (next) next.focus({ preventScroll: true });
  });
  update();
  addEventListener('pageshow', update);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') update();
  });
})();`;

/** The ribbon's style, markup and script, ready to insert at the top of a page's body. */
export const ribbonHtml = `<style>${css}</style>
<div class="ad-ribbon" role="region" aria-label="Announcement" data-ribbon data-ends="${escape(ribbon.endsAt)}" data-key="${escape(storageKey)}" hidden>
  <p class="ad-ribbon-text"><strong>${escape(ribbon.lead)}</strong> ${escape(ribbon.text)} <a class="ad-ribbon-link" href="${escape(ribbon.link.href)}">${escape(ribbon.link.text)} <span aria-hidden="true">→</span></a></p>
  <button class="ad-ribbon-close" type="button" aria-label="Dismiss the announcement"><svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1.5"></path></svg></button>
</div>
<script>${script}</script>`;
