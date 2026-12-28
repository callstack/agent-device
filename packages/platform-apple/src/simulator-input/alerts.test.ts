import { expect, test, vi } from 'vitest';
import { nativeAlert } from './alerts.ts';

const signal = new AbortController().signal;
const input = { appBundleId: 'dev.example', timeoutMs: 100 };
const prompt = {
  pid: 123,
  system: true,
  title: 'Notifications',
  message: 'Permission',
  buttons: [
    { label: 'Don’t Allow', x: 10, y: 20 },
    { label: 'Allow', x: 50, y: 20 },
  ],
};

test.each(['get', 'wait'] as const)(
  'alert %s reads the system choices without acting',
  async (action) => {
    const request = vi.fn(async () => prompt);
    expect(await nativeAlert(action, input, signal, request)).toMatchObject({
      alert: { source: 'system-dialog', buttons: ['Don’t Allow', 'Allow'] },
    });
    expect(request.mock.calls).toEqual([[input.appBundleId]]);
  },
);
test.each([
  ['accept', 'Allow'],
  ['dismiss', 'Don’t Allow'],
] as const)(
  '%s revalidates the full observation and verifies disappearance',
  async (action, label) => {
    const request = vi.fn().mockResolvedValueOnce(prompt).mockResolvedValue(null);
    expect(await nativeAlert(action, input, signal, request)).toMatchObject({
      handled: true,
      button: label,
    });
    expect(request.mock.calls).toEqual([
      [input.appBundleId],
      [input.appBundleId, expect.objectContaining({ observation: prompt, label })],
      [input.appBundleId],
    ]);
  },
);
test('refuses ambiguous, missing and contradictory choices before sending', async () => {
  for (const label of ['Cancel', 'Allow', 'Don’t Allow']) {
    const request = vi.fn(async () => ({
      ...prompt,
      buttons: [...prompt.buttons, prompt.buttons[0]],
    }));
    await expect(
      nativeAlert('dismiss', { ...input, label }, signal, request),
    ).rejects.toMatchObject({ details: { dispatched: 'no' } });
    expect(request).toHaveBeenCalledTimes(1);
  }
});
test('never retries uncertain delivery', async () => {
  const request = vi.fn().mockResolvedValueOnce(prompt).mockRejectedValue(new Error('lost'));
  await expect(nativeAlert('accept', input, signal, request)).rejects.toThrow('lost');
  expect(request).toHaveBeenCalledTimes(2);
});
test('unreadable alert evidence is not absence', async () => {
  const result = await nativeAlert('get', input, signal, async () => ({ ...prompt, buttons: [] }));
  expect(result).not.toEqual(await nativeAlert('get', input, signal, async () => null));
});
