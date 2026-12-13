import { expect, test } from 'vitest';
import { apksimInteractor } from './interactions.ts';

test('fill uses selection and replacement, preserving Unicode and embedded line breaks', async () => {
  let value = '';
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    if (line.startsWith('input text ')) value = JSON.parse(line.slice(11));
    if (line === 'dump-views')
      return Buffer.from(
        JSON.stringify({
          display: { width: 100, height: 100 },
          windows: [
            {
              root: {
                class: 'android.widget.EditText',
                text: value,
                focused: true,
                bounds: [0, 0, 20, 20],
              },
            },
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
    'dump-views',
    'input tap 1 3',
    'dump-views',
    'input key CTRL+A DEL',
    'input text ' + JSON.stringify('π\n"A"'),
    'dump-views',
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

test.each([
  ['replacement', 0],
  ['focus loss', 1],
  ['truncation', 3],
  ['failed clear', 2],
] as const)('fill refuses %s and discloses completed input', async (scenario, steps) => {
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    if (line !== 'dump-views') calls.push(line);
    const root = {
      class: 'android.widget.EditText',
      resourceId: scenario === 'replacement' ? 'other' : 'name',
      focused: scenario !== 'focus loss',
      text: 'short',
      bounds: [0, 0, 20, 20],
    };
    return Buffer.from(
      JSON.stringify({ display: { width: 100, height: 100 }, windows: [{ root }] }),
    );
  }, new AbortController().signal);
  await expect(
    input.fill(2, 3, scenario === 'failed clear' ? '' : 'longer', 0, {
      target: { identifier: 'name' },
    }),
  ).rejects.toMatchObject({ details: steps ? { dispatchedSteps: steps } : { dispatched: 'no' } });
  expect(calls).toHaveLength(steps);
});

test('backspaces become delete events', async () => {
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    return Buffer.alloc(0);
  }, new AbortController().signal);
  await input.type('\b\b');
  expect(calls).toEqual(['input key DEL DEL']);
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

test('live text uses the resolved target beneath an overlapping label', async () => {
  const bounds = [0, 0, 20, 20];
  const root = {
    bounds,
    resourceId: 'field',
    class: 'android.widget.EditText',
    text: 'Taylor',
    children: [{ bounds, desc: 'Name', resourceId: 'label' }],
  };
  const input = apksimInteractor(
    async () =>
      Buffer.from(
        JSON.stringify({
          display: { width: 100, height: 100 },
          windows: [{ title: 'org.example/.Main', root }],
        }),
      ),
    new AbortController().signal,
  );
  const read = (identifier: string) =>
    input.readTextAtPoint?.({ x: 1, y: 2 }, { target: { identifier, bundleId: 'org.example' } });
  expect(await read('field')).toBe('Taylor');
  expect(await read('label')).toBe('Name');
  expect(await read('gone')).toBeUndefined();
});
