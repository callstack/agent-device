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
test('refuses ambiguous and missing choices before sending', async () => {
  for (const label of ['Cancel', 'Don’t Allow']) {
    const request = vi.fn(async () => ({
      ...prompt,
      buttons: [...prompt.buttons, prompt.buttons[0]],
    }));
    await expect(
      nativeAlert('dismiss', { ...input, label }, signal, request),
    ).rejects.toMatchObject({ details: { reason: 'alert_button_undecided', dispatched: 'no' } });
    expect(request).toHaveBeenCalledTimes(1);
  }
});
test('an exact label overrides the default dismissal ranking', async () => {
  const request = vi.fn().mockResolvedValueOnce(prompt).mockResolvedValue(null);
  expect(await nativeAlert('dismiss', { ...input, label: 'Allow' }, signal, request)).toMatchObject(
    {
      handled: true,
      button: 'Allow',
    },
  );
  expect(request.mock.calls[1]).toEqual([
    input.appBundleId,
    expect.objectContaining({ observation: prompt, label: 'Allow' }),
  ]);
});
test('never retries uncertain delivery', async () => {
  const request = vi.fn().mockResolvedValueOnce(prompt).mockRejectedValue(new Error('lost'));
  await expect(nativeAlert('accept', input, signal, request)).rejects.toThrow('lost');
  expect(request).toHaveBeenCalledTimes(2);
});
test('unreadable alert evidence is not absence', async () => {
  const result = await nativeAlert('get', input, signal, async () => ({ ...prompt, buttons: [] }));
  expect(result).toMatchObject({ kind: 'alertStatus', status: 'undecided', alert: null });
  expect(await nativeAlert('get', input, signal, async () => null)).toMatchObject({
    kind: 'alertStatus',
    status: 'none',
    alert: null,
  });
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

test('an unreadable initial alert sends no contact', async () => {
  const request = vi.fn().mockRejectedValue(new AppError('COMMAND_FAILED', 'offline'));
  await expect(nativeAlert('dismiss', input, signal, request)).rejects.toMatchObject({
    details: { dispatched: 'no' },
  });
  expect(request.mock.calls).toEqual([[input.appBundleId]]);
});

test.each(['', undefined])('only app dialogs can omit their title (%s)', async (title) => {
  const dialog = { ...prompt, system: false, title };
  const request = vi.fn().mockResolvedValueOnce(dialog).mockResolvedValue(null);
  expect(await nativeAlert('dismiss', input, signal, request)).toMatchObject({
    handled: true,
    button: 'Don’t Allow',
  });
  expect(request.mock.calls[1]?.[1].observation).toEqual(dialog);
  expect(await nativeAlert('get', input, signal, async () => ({ ...prompt, title }))).toMatchObject(
    { status: 'undecided' },
  );
});
