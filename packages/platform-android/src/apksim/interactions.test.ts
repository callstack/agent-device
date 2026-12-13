import { expect, test } from 'vitest';
import { apksimInteractor } from './interactions.ts';

test('fill uses selection and replacement, preserving Unicode and embedded line breaks', async () => {
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    if (line === 'dump-views')
      return Buffer.from(
        JSON.stringify({
          display: { width: 100, height: 100 },
          windows: [
            { root: { class: 'android.widget.EditText', focused: true, bounds: [0, 0, 20, 20] } },
          ],
        }),
      );
    return Buffer.alloc(0);
  }, new AbortController().signal);
  await input.fill(1.4, 2.7, 'π\n"A"');
  await input.longPress(4, 5, 1);
  await input.keyboardEnter?.();
  await input.setOrientation('landscape-left');
  await input.back();
  expect(calls).toEqual([
    'input tap 1 3',
    'dump-views',
    'input key CTRL+A DEL',
    'input text ' + JSON.stringify('π\n"A"'),
    'input down 4 5',
    'input up 4 5',
    'input key ENTER',
    'rotate 90',
    'back',
  ]);
});

test('display queries do not require the view tree', async () => {
  const input = apksimInteractor(async (line) => {
    expect(line).toBe('display');
    return Buffer.from('{"width":1080,"height":2400,"densityDpi":420}');
  }, new AbortController().signal);
  expect(await input.gestureViewport?.()).toEqual({ x: 0, y: 0, width: 1080, height: 2400 });
  expect(await input.readDisplayDensity?.()).toBe(2.625);
});

test('dismiss moves focus only for a visible IME and reports the observed result', async () => {
  const calls: string[] = [];
  const visibility = [true, true, true, false, false];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    if (line === 'input key TAB') return Buffer.alloc(0);
    return Buffer.from(JSON.stringify({ imeRequestedVisible: visibility.shift() }));
  }, new AbortController().signal);
  expect(await input.keyboardStatus?.()).toMatchObject({ visible: true });
  expect(await input.keyboardDismiss?.()).toMatchObject({ dismissed: true, visible: false });
  expect(await input.keyboardDismiss?.()).toMatchObject({ attempts: 0, wasVisible: false });
  expect(calls).toEqual([
    'input ime',
    'input ime',
    'input key TAB',
    'input ime',
    'input ime',
    'input ime',
  ]);
});

test('dismiss crosses a second editor and ignores a stale visibility request after focus leaves', async () => {
  let tabs = 0;
  const input = apksimInteractor(async (line) => {
    if (line === 'input key TAB') tabs += 1;
    return Buffer.from(
      JSON.stringify({
        imeRequestedVisible: true,
        editorInputType: ['0x200021', '0x204081', '0x0'][tabs],
      }),
    );
  }, new AbortController().signal);
  expect(await input.keyboardDismiss?.()).toMatchObject({ attempts: 2, dismissed: true });
  expect(await input.keyboardStatus?.()).toMatchObject({ visible: false });
});

test('fill discloses a tap without clearing a different editor', async () => {
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    return Buffer.from(
      JSON.stringify({
        display: { width: 100, height: 100 },
        windows: [
          { root: { class: 'android.widget.EditText', focused: true, bounds: [50, 50, 80, 80] } },
        ],
      }),
    );
  }, new AbortController().signal);
  await expect(input.fill(2, 3, 'replace')).rejects.toMatchObject({
    details: { dispatchedSteps: 1 },
  });
  expect(calls).toEqual(['input tap 2 3', 'dump-views']);
  await input.type('\b\b');
  expect(calls.at(-1)).toBe('input key DEL DEL');
});

test('rejects a multi-sample path before dispatch', async () => {
  const input = apksimInteractor(async () => {
    throw new Error('unexpected dispatch');
  }, new AbortController().signal);
  await expect(
    input.performGesture?.({
      topology: 'single',
      intent: 'pan',
      executionProfile: 'timed-pan',
      durationMs: 600,
      viewport: { x: 0, y: 0, width: 500, height: 500 },
      pointers: [
        {
          pointerId: 0,
          samples: [
            { offsetMs: 0, point: { x: 20, y: 60 } },
            { offsetMs: 300, point: { x: 15, y: 90 } },
            { offsetMs: 600, point: { x: 10, y: 30 } },
          ],
        },
      ],
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});
