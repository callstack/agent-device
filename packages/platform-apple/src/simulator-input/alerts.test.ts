import { AppError } from '@agent-device/kernel/errors';
import { expect, test, vi } from 'vitest';
import { nativeAlert } from './alerts.ts';

const signal = new AbortController().signal;
const input = { appBundleId: 'dev.example', timeoutMs: 100 };
const prompt = {
  rotation: 'rot270',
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

test.each(['accept', 'dismiss'] as const)(
  '%s never reports no dispatch when the confirmation read fails',
  async (action) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(prompt)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new AppError('COMMAND_FAILED', 'reader gone', { reason: 'no-report', dispatched: 'no' }),
      );
    await expect(nativeAlert(action, input, signal, request)).rejects.toMatchObject({
      details: { reason: 'no-report', dispatched: 'unknown', dispatchedSteps: 1 },
    });
    expect(request).toHaveBeenCalledTimes(3);
  },
);

test('a live dialog mismatch still refuses before any dispatch', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(prompt)
    .mockRejectedValueOnce(
      new AppError('COMMAND_FAILED', 'dialog changed', {
        reason: 'alert-changed',
        dispatched: 'no',
      }),
    );
  await expect(nativeAlert('accept', input, signal, request)).rejects.toMatchObject({
    details: { reason: 'alert-changed', dispatched: 'no' },
  });
  expect(request).toHaveBeenCalledTimes(2);
});
