import path from 'node:path';
import { promises as fs } from 'node:fs';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { afterEach, expect, test, vi } from 'vitest';
import { apksimInteractor } from './interactions.ts';

afterEach(() => {
  vi.useRealTimers();
});

/** Runs a fill that the editor never confirms, without the real wait. */
async function expectFillRefused(fill: () => Promise<unknown>, error: object) {
  vi.useFakeTimers();
  const refused = expect(fill()).rejects.toMatchObject(error);
  await vi.runAllTimersAsync();
  await refused;
}

type EditorState = {
  value: string;
  focused: boolean;
  /** Dumps left in which no editor covers the point. */
  gap?: number;
  /** An unfocused sibling editor drawn over the point. */
  over?: string;
};

/**
 * An editor that shows its input only after `lag` more view dumps, as an app does after a frame.
 * `react` runs after the default effect of each input line and can change the app state.
 */
function laggingEditor(
  initial: string,
  lag: number,
  mask = (value: string) => value,
  react?: (line: string, state: EditorState) => void,
) {
  const state: EditorState = { value: initial, focused: false };
  const frames: EditorState[] = Array(lag).fill({ ...state });
  const calls: string[] = [];
  const editor = (text: string, focused: boolean, children?: object[]) => ({
    class: 'android.widget.EditText',
    text: mask(text),
    focused,
    bounds: [0, 0, 20, 20],
    children,
  });
  const control = async (line: string) => {
    if (line === 'dump-views') {
      frames.push({ ...state, gap: state.gap ? state.gap-- : 0 });
      const shown = frames.shift() ?? state;
      const over = shown.over === undefined ? undefined : [editor(shown.over, false)];
      const root = shown.gap
        ? { class: 'android.view.View', bounds: [0, 0, 20, 20] }
        : editor(shown.value, shown.focused, over);
      return Buffer.from(
        JSON.stringify({ display: { width: 100, height: 100 }, windows: [{ root }] }),
      );
    }
    calls.push(line);
    if (line.startsWith('input tap ')) state.focused = true;
    if (line.startsWith('input delete ')) {
      const [before, after] = line.split(' ').slice(2).map(Number);
      if (Math.min(before ?? 0, after ?? 0) >= state.value.length) state.value = '';
    }
    if (line.startsWith('input text ')) state.value += JSON.parse(line.slice(11));
    react?.(line, state);
    return Buffer.alloc(0);
  };
  return { control, calls };
}

test('fill replaces the old text and waits for the app to show the new text', async () => {
  const { control, calls } = laggingEditor('old 😀', 2);
  const input = apksimInteractor(control, new AbortController().signal);
  await input.fill(1.4, 2.7, 'π\n"A"');
  await input.fill(1.4, 2.7, '');
  await input.longPress(4, 5, 1);
  await input.keyboardEnter?.();
  await input.setOrientation('landscape-left');
  await input.back();
  expect(calls).toEqual([
    'input tap 1 3',
    'input delete 1000000 1000000',
    'input text ' + JSON.stringify('π\n"A"'),
    'input tap 1 3',
    'input delete 1000000 1000000',
    'input down 4 5',
    'input up 4 5',
    'input key ENTER',
    'rotate 90',
    'back',
  ]);
});

test('fill confirms a password field by the length of its mask', async () => {
  const signal = new AbortController().signal;
  const bullets = (value: string) => '•'.repeat(value.length);
  await apksimInteractor(laggingEditor('', 1, bullets).control, signal).fill(1, 2, 'secret');
  const truncated = laggingEditor('', 1, (value) => bullets(value).slice(1));
  await expectFillRefused(
    async () => await apksimInteractor(truncated.control, signal).fill(1, 2, 'secret'),
    { code: 'COMMAND_FAILED', details: { dispatched: 'unknown' } },
  );
});

test('fill counts mask characters in UTF-16 units', async () => {
  const bullets = (value: string) => '•'.repeat(value.length);
  const editor = laggingEditor('', 1, bullets);
  await apksimInteractor(editor.control, new AbortController().signal).fill(1, 2, 'a😀');
});

test('fill sees an old password of the same length go before it trusts the mask', async () => {
  const signal = new AbortController().signal;
  const bullets = (value: string) => '•'.repeat(value.length);
  await apksimInteractor(laggingEditor('abcd', 2, bullets).control, signal).fill(1, 2, 'wxyz');
  const rejecting = laggingEditor('abcd', 2, bullets, rejectText);
  await expectFillRefused(
    async () => await apksimInteractor(rejecting.control, signal).fill(1, 2, 'wxyz'),
    { code: 'COMMAND_FAILED', message: 'APKSim did not confirm the requested text.' },
  );
});

function rejectText(line: string, state: EditorState) {
  if (line.startsWith('input text ')) state.value = '';
}

test('fill waits out frames without the editor under the point', async () => {
  const editor = laggingEditor('old', 1, undefined, (line, state) => {
    if (line.startsWith('input ')) state.gap = 2;
  });
  await apksimInteractor(editor.control, new AbortController().signal).fill(1, 2, 'new');
});

test('fill does not accept an unfocused sibling that moves under the point', async () => {
  const swapped = laggingEditor('', 1, undefined, (line, state) => {
    rejectText(line, state);
    if (line.startsWith('input text ')) state.over = 'wxyz';
  });
  await expectFillRefused(
    async () =>
      await apksimInteractor(swapped.control, new AbortController().signal).fill(1, 2, 'wxyz'),
    { message: 'APKSim did not confirm the requested text.', details: { dispatchedSteps: 3 } },
  );
});

test('a delayed fill stops when focus leaves the editor', async () => {
  const advancing = laggingEditor('', 0, undefined, (line, state) => {
    if (line.startsWith('input text ')) state.focused = false;
  });
  await expectFillRefused(
    async () =>
      await apksimInteractor(advancing.control, new AbortController().signal).fill(1, 2, '12', 100),
    { message: 'Focus left the APKSim editor during fill.', details: { dispatchedSteps: 3 } },
  );
  expect(advancing.calls.at(-1)).toBe('input text "1"');
});

test('fill confirms a field that fills itself on focus only after it reads empty', async () => {
  const bullets = (value: string) => '•'.repeat(value.length);
  const saved = laggingEditor('', 2, bullets, (line, state) => {
    rejectText(line, state);
    if (line.startsWith('input tap ')) state.value = 'abcd';
  });
  await expectFillRefused(
    async () =>
      await apksimInteractor(saved.control, new AbortController().signal).fill(1, 2, 'wxyz'),
    { message: 'APKSim did not confirm the requested text.' },
  );
});

const afterDelete: Record<string, Partial<EditorState>> = {
  'focus moves to another editor': { focused: false },
  'the delete removes one character': { value: 'abc' },
};

test.each(Object.keys(afterDelete))('fill sends no text when %s', async (scenario) => {
  const bullets = (value: string) => '•'.repeat(value.length);
  const editor = laggingEditor('abcd', 1, bullets, (line, state) => {
    if (line.startsWith('input delete ')) Object.assign(state, afterDelete[scenario]);
    if (line.startsWith('input text ')) state.value = state.value.slice(0, 4);
  });
  await expectFillRefused(
    async () =>
      await apksimInteractor(editor.control, new AbortController().signal).fill(1, 2, 'wxyz'),
    {
      message: 'APKSim did not clear the focused field.',
      details: { dispatchedSteps: 2, dispatched: 'unknown' },
    },
  );
  expect(editor.calls).toEqual(['input tap 1 2', 'input delete 1000000 1000000']);
});

test('a view dump that never answers ends the wait at its budget', async () => {
  const editor = laggingEditor('', 0);
  let dumps = 0;
  const control = async (line: string, signal?: AbortSignal) => {
    if (line !== 'dump-views' || ++dumps < 3) return await editor.control(line);
    return await new Promise<Buffer>((_, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason)),
    );
  };
  await expectFillRefused(
    async () => await apksimInteractor(control, new AbortController().signal).fill(1, 2, 'new'),
    { message: 'APKSim did not clear the focused field.', details: { dispatchedSteps: 2 } },
  );
});

test('settings send only appearance to APKSim', async () => {
  const calls: string[] = [];
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    return Buffer.from(line === 'dumpsys activity activities' ? 'idle=true topResumed=true' : '');
  }, new AbortController().signal);
  await input.setSetting('appearance', 'dark');
  await expect(input.setSetting('location', 'on')).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  expect(calls).toEqual(['night yes', 'dumpsys activity activities']);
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
  await expectFillRefused(
    async () => await input.fill(2, 3, 'longer', 0, { target: { identifier: 'name' } }),
    {
      code: 'COMMAND_FAILED',
      details: steps ? { dispatchedSteps: steps, dispatched: 'unknown' } : { dispatched: 'no' },
    },
  );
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

test('capture validates PNG before writing and scroll dispatches the planned swipe', async () => {
  const dir = await mkdtempForTest('ad-capture-');
  const out = path.join(dir, 'capture.png');
  const calls: string[] = [];
  let png = Buffer.alloc(0);
  const input = apksimInteractor(async (line) => {
    calls.push(line);
    return line === 'display' ? Buffer.from('{"width":1080,"height":2400,"densityDpi":420}') : png;
  }, new AbortController().signal);
  try {
    await expect(input.screenshot(out, { stabilize: true })).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
    await expect(input.screenshot(out)).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(await fs.readdir(dir)).toEqual([]);
    png = Buffer.from('89504e470d0a1a0a', 'hex');
    await input.screenshot(out);
    expect(await fs.readFile(out)).toEqual(png);
    const plan = await input.scroll('down', { pixels: 200, durationMs: 123 });
    if (!plan) throw new Error('Missing scroll plan');
    expect(calls.at(-1)).toBe(['input swipe', plan.x1, plan.y1, plan.x2, plan.y2, 123].join(' '));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('invalid IME JSON does not expose the response through the parse error', async () => {
  const input = apksimInteractor(
    async () => Buffer.from('private-text'),
    new AbortController().signal,
  );
  await expect(input.keyboardStatus?.()).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    cause: undefined,
  });
});

test('a broken view dump during the wait fails the fill at once', async () => {
  const editor = laggingEditor('', 0);
  let dumps = 0;
  const control = async (line: string) =>
    line === 'dump-views' && ++dumps > 1 ? Buffer.from('not json') : await editor.control(line);
  await expect(
    apksimInteractor(control, new AbortController().signal).fill(1, 2, 'new'),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED', details: { dispatchedSteps: 1 } });
});
