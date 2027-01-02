import { afterEach, expect, test, vi } from 'vitest';
import { makeIosAppSession } from '../../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../../__tests__/support/store-factory.ts';
import { markPostOpenStabilization } from '../../../../core/deferred-interaction-outcome.ts';
import { captureSnapshotForSession } from '../../index.ts';

afterEach(() => {
  vi.useRealTimers();
});

test.each([false, true])(
  'first press publishes only the settled live target (moved: %s)',
  async (moved) => {
    const store = makeSessionStore('ios-first-press-');
    const session = makeIosAppSession('cold');
    const ref = store.publish(session.name, session);
    markPostOpenStabilization(session, 'observable');
    vi.useFakeTimers();
    const samples: Array<true | undefined> = [];
    const capture = () =>
      captureSnapshotForSession(ref, {}, store, () => ({}), {
        interactiveOnly: true,
        includeRects: true,
        boundCapture: async (input) => {
          samples.push(input.firstScreenBaseline);
          expect(input.options).toMatchObject({
            appBundleId: session.appBundleId,
            includeRects: true,
          });
          const y = moved && !input.firstScreenBaseline ? 360 : 100;
          return {
            backend: 'xctest',
            producer: 'simulator-ax-bridge',
            nodes: [
              {
                index: 0,
                type: 'Button',
                label: 'Row 4',
                identifier: 'row-4',
                hittable: true,
                rect: { x: 10, y, width: 200, height: 44 },
              },
            ],
          };
        },
      });
    const result = capture();
    await vi.advanceTimersByTimeAsync(199);
    expect(samples).toEqual([true]);
    expect(session.snapshot).toBeUndefined();
    if (moved) {
      await vi.advanceTimersByTimeAsync(200);
      expect(samples).toEqual([true, undefined]);
      expect(session.snapshot).toBeUndefined();
    }
    await vi.advanceTimersByTimeAsync(1);
    const settled = await result;
    expect(samples).toEqual(moved ? [true, undefined, undefined] : [true, undefined]);
    expect(session.snapshot).toBe(settled);
    expect(settled.nodes[0]?.rect?.y).toBe(moved ? 360 : 100);
    await capture();
    expect(samples.at(-1)).toBeUndefined();
  },
);
