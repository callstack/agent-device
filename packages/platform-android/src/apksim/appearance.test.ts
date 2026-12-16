import { expect, onTestFinished, test, vi } from 'vitest';
import { unavailableControl } from './control.ts';
import { setApksimAppearance } from './appearance.ts';

const idle = 'state=RESUMED finishing=false idle=true topResumed=true launched=true';
const redrawing = 'state=RESUMED finishing=false idle=false topResumed=true launched=true';

function harness(night = 'no', activities: string[] = [idle]) {
  const control = vi.fn(async (line: string) => {
    if (line === 'night') return Buffer.from(`Night mode: ${night} (configuration night=no)\n`);
    if (line === 'dumpsys activity activities')
      return Buffer.from(activities.length > 1 ? activities.shift()! : activities[0]!);
    return Buffer.alloc(0);
  });
  const set = async (state: string) =>
    await setApksimAppearance(control, new AbortController().signal, state);
  return { control, set, lines: () => control.mock.calls.map(([line]) => line) };
}

test.each([
  ['dark', 'night yes'],
  ['light', 'night no'],
])('%s sends %s and waits until the relaunched activity is idle', async (state, line) => {
  const { set, lines } = harness('no', [redrawing, redrawing, idle]);
  expect(await set(state)).toBeUndefined();
  expect(lines()).toEqual([line, ...Array(3).fill('dumpsys activity activities')]);
});

test.each([
  ['yes', 'night no'],
  ['no', 'night yes'],
  ['auto', 'night yes'],
])('toggle from night mode %s sends %s', async (night, line) => {
  const { set, lines } = harness(night);
  await set('toggle');
  expect(lines().slice(0, 2)).toEqual(['night', line]);
});

test('an invalid state or an unreadable night mode changes nothing', async () => {
  const unreadable = harness('???');
  await expect(unreadable.set('toggle')).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(unreadable.lines()).toEqual(['night']);
  const invalid = harness();
  await expect(invalid.set('sepia')).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(invalid.lines()).toEqual([]);
});

test('an app that keeps redrawing still reports the applied setting', async () => {
  vi.useFakeTimers();
  try {
    const { set } = harness('no', [redrawing]);
    const result = set('dark');
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await result).toEqual({
      message: 'Updated setting: appearance. The app has not finished redrawing.',
    });
  } finally {
    vi.useRealTimers();
  }
});

test('an app that stops after the change does not claim that nothing was dispatched', async () => {
  const { control, set } = harness();
  control.mockResolvedValueOnce(Buffer.alloc(0)).mockRejectedValueOnce(unavailableControl());
  const failure = await set('dark').catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: 'COMMAND_FAILED',
    details: { dispatched: 'unknown', reason: 'android_apksim_control_unavailable' },
  });
});

test('a probe that gets no answer ends with the redraw budget', async () => {
  const control = async (line: string, signal?: AbortSignal) => {
    if (line !== 'dumpsys activity activities') return Buffer.alloc(0);
    return await new Promise<Buffer>((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const result = setApksimAppearance(control, new AbortController().signal, 'dark');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await result).toEqual({
    message: 'Updated setting: appearance. The app has not finished redrawing.',
  });
});

test('a slow redraw is reported only for an app that still answers', async () => {
  const crashed = new Error('The app crashed on apksim.');
  const control = async (line: string, signal?: AbortSignal) => {
    if (line === 'ping') throw crashed;
    if (line !== 'dumpsys activity activities') return Buffer.alloc(0);
    return await new Promise<Buffer>((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const result = setApksimAppearance(control, new AbortController().signal, 'dark').catch(
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await result).toBe(crashed);
});
