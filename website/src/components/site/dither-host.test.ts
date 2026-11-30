import { afterEach, expect, test, vi } from 'vitest';
import { host } from './dither-host';
import { animate } from './dither';

vi.mock('./dither', () => ({
  animate: vi.fn(() => ({ setSize: vi.fn(), setVisible: vi.fn() })),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a canvas mounted after a worker load error draws on the page', async () => {
  const worker = new EventTarget();
  vi.stubGlobal(
    'Worker',
    class {
      addEventListener = worker.addEventListener.bind(worker);
      postMessage() {}
    },
  );
  class Observer {
    observe() {}
  }
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('IntersectionObserver', Observer);
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '10 20 30' }));
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const canvas = () => ({ dataset: {}, transferControlToOffscreen: vi.fn(() => ({})) });
  const first = canvas();
  await host(first as unknown as HTMLCanvasElement);
  expect(first.transferControlToOffscreen).toHaveBeenCalledOnce();
  worker.dispatchEvent(new Event('error'));

  const later = canvas();
  await host(later as unknown as HTMLCanvasElement);
  expect(later.transferControlToOffscreen).not.toHaveBeenCalled();
  expect(animate).toHaveBeenCalledWith(later, expect.anything());
});
