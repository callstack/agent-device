import { expect, test, vi } from 'vitest';
import { planMetroForward } from './session-metro-forward.ts';

test('reuse the same port, retire it on change and roll back a failed launch', async () => {
  const close = vi.fn(async () => {});
  const create = vi.fn(async () => close);
  await using first = planMetroForward(undefined, 8085);
  await first.request?.start(create);
  const route = await first.finish(true);
  first.commit();
  await using repeat = planMetroForward(route, 8085);
  await repeat.request?.start(create);
  expect(await repeat.finish(true)).toBe(route);
  repeat.commit();
  expect(create).toHaveBeenCalledTimes(1);
  const replacement = vi.fn(async () => {});
  {
    await using change = planMetroForward(route, 9999);
    await change.request?.start(async () => replacement);
    expect(close).toHaveBeenCalledTimes(1);
  }
  expect(replacement).toHaveBeenCalledTimes(1);
  await route?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test('unsupported providers and tunnel failures never confirm forwarding', async () => {
  await using plan = planMetroForward(undefined, 8085);
  await expect(plan.finish(true)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  await expect(
    plan.request?.start(async () => {
      throw new Error('in use');
    }),
  ).rejects.toThrow('in use');
  await expect(plan.finish(true)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});
