// Starts a dithered canvas (see Dither.astro). Where the browser can, the canvas is handed to a
// worker so building and drawing the scene never blocks the page; otherwise it runs here.
import type { DitherOptions } from './dither';

let worker: Worker | null | undefined;
let next = 0;

/** The shared worker, or undefined where workers are unavailable or cannot start. */
function startWorker(): Worker | undefined {
  if (worker === null || typeof Worker === 'undefined') return undefined;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./dither.worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {
    console.error('dither: the worker cannot start; drawing on the page instead.', error);
    return undefined;
  }
  // Transferred canvases belong to the worker. Later canvases can still draw on the page.
  const startup = new AbortController();
  worker.addEventListener(
    'message',
    (event) => {
      if (event.data === 'ready') startup.abort();
    },
    { signal: startup.signal },
  );
  worker.addEventListener(
    'error',
    (event) => {
      startup.abort();
      worker = null;
      console.error('dither: the worker failed.', event.message);
    },
    { signal: startup.signal },
  );
  return worker;
}

export async function host(canvas: HTMLCanvasElement) {
  const options: DitherOptions = {
    scene: canvas.dataset.scene ?? 'loop',
    focus: Number(canvas.dataset.focus ?? 0.72),
    cell: Number(canvas.dataset.cell ?? 2),
    rgb: getComputedStyle(document.documentElement)
      .getPropertyValue('--accent-rgb')
      .trim()
      .split(/\s+/)
      .map(Number),
    still: matchMedia('(prefers-reduced-motion: reduce)').matches,
  };

  let setSize: (width: number, height: number) => void;
  let setVisible: (on: boolean) => void;
  const w = 'transferControlToOffscreen' in canvas ? startWorker() : undefined;
  if (w) {
    const id = next++;
    const offscreen = canvas.transferControlToOffscreen();
    w.postMessage({ type: 'init', id, canvas: offscreen, ...options }, [offscreen]);
    setSize = (width, height) => w.postMessage({ type: 'size', id, width, height });
    setVisible = (on) => w.postMessage({ type: 'visible', id, on });
  } else {
    const run = (await import('./dither')).animate(canvas, options);
    setSize = run.setSize;
    setVisible = run.setVisible;
  }

  new ResizeObserver(() => setSize(canvas.clientWidth, canvas.clientHeight)).observe(canvas);
  new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting)).observe(canvas);
}
