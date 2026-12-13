import { expect, test } from 'vitest';
import { captureViews, parseViews } from './views.ts';

const display = { width: 1080, height: 2400, densityDpi: 420, rotation: 0 };
const bounds = [10, 20, 50, 70];
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

test('preserves Compose virtual children, their ancestry and Android accessible labels', () => {
  const root = {
    class: 'ComposeView',
    bounds,
    children: [
      {
        class: 'android.widget.EditText',
        id: 'short',
        resourceId: 'name',
        virtual: true,
        virtualId: 5,
        bounds,
        text: 'Ada',
        desc: 'Your name',
        shown: true,
        enabled: true,
        clickable: true,
        focused: true,
      },
      {
        class: 'android.widget.Button',
        virtual: true,
        virtualId: 7,
        id: 'greet',
        bounds,
        desc: 'Greet',
        shown: false,
        enabled: false,
        focused: false,
        clickable: false,
      },
    ],
  };
  const { snapshot, focusedTitle } = parseViews(
    bytes({
      display,
      windows: [{ root, title: 'dev.example/.Main', focused: true }, { root: { bounds } }],
    }),
  );
  expect(snapshot).toMatchObject({
    backend: 'android',
    producer: 'apksim-views',
    viewport: { width: 1080, height: 2400 },
    androidSnapshot: { backend: 'apksim', pixelDensity: 2.625 },
  });
  expect(focusedTitle).toBe('dev.example/.Main');
  expect(snapshot.nodes).toMatchObject([
    { index: 0, depth: 0, type: 'ComposeView' },
    {
      parentIndex: 0,
      depth: 1,
      identifier: 'name',
      editable: true,
      label: 'Ada',
      contentDescription: 'Your name',
      rect: { x: 10, y: 20, width: 40, height: 50 },
      visibleToUser: true,
      enabled: true,
      focused: true,
      clickable: true,
    },
    {
      parentIndex: 0,
      depth: 1,
      identifier: 'greet',
      label: 'Greet',
      text: '',
      visibleToUser: false,
      enabled: false,
      focused: false,
      clickable: false,
    },
    { index: 3, depth: 0 },
  ]);
});

test('invalid geometry and incomplete hierarchies fail capture', () => {
  for (const value of [
    {},
    { display, windows: [{ root: { bounds: [1, 2] } }] },
    { display, windows: [{ root: { bounds, children: {} } }] },
  ]) {
    expect(() => parseViews(bytes(value))).toThrow();
  }
});

test('only fields expose values and identical descriptions do not repeat the label', () => {
  const root = {
    class: 'android.widget.TextView',
    text: 'Name',
    desc: 'Name',
    bounds,
    children: [{ class: 'android.widget.AutoCompleteTextView', text: 'Ada', bounds }],
  };
  const { snapshot } = parseViews(bytes({ display, windows: [{ root }] }));
  expect(snapshot.nodes[0]?.value).toBeUndefined();
  expect(snapshot.nodes[0]?.contentDescription).toBeUndefined();
  expect(snapshot.nodes[1]).toMatchObject({ editable: true, value: 'Ada' });
});

test.each([0, 90, 180])(
  'snapshot checks display stability across a dump ending at %i degrees',
  async (rotation) => {
    const commands: string[] = [];
    const snapshot = await captureViews(async (command) => {
      commands.push(command);
      if (command === 'dump-views') return bytes({ display, windows: [] });
      return bytes(commands.length === 1 ? display : { ...display, rotation });
    }, new AbortController().signal);
    expect(commands).toEqual(['display', 'dump-views', 'display']);
    expect(snapshot.viewport).toEqual(rotation ? undefined : { width: 1080, height: 2400 });
  },
);
