import { expect, test, vi } from 'vitest';
import { planMetroForward } from './session-metro-forward.ts';

async function setup() {
  const close = vi.fn(async () => {});
  const start = vi.fn(async () => close);
  const params = { deviceId: 'first', port: 8085, start };
  await using first = await planMetroForward(params);
  const previous = await first.finish(true);
  first.commit();
  return { params: { ...params, previous }, close };
}

test('reuses one port and rolls back only the failed replacement', async () => {
  const { params, close } = await setup();
  await using repeat = await planMetroForward(params);
  expect(await repeat.finish(true)).toBe(params.previous);
  repeat.commit();
  expect(params.start).toHaveBeenCalledTimes(1);
  const replacement = vi.fn(async () => {});
  {
    await using change = await planMetroForward({
      ...params,
      port: 9999,
      start: async () => replacement,
    });
    expect(change.port).toBe(9999);
  }
  expect(replacement).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await params.previous?.close();
  await params.previous?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test.each([8085, undefined])(
  'switching devices retires the previous route with port %s',
  async (port) => {
    const { params, close } = await setup();
    await using change = await planMetroForward({ ...params, deviceId: 'second', port });
    const next = await change.finish(false);
    change.commit();
    expect(next?.deviceId).toBe(port ? 'second' : undefined);
    expect(close).toHaveBeenCalledTimes(1);
    expect(params.start).toHaveBeenCalledTimes(port ? 2 : 1);
  },
);

test('switches the single iOS tunnel before binding and releases it on manual routing', async () => {
  const { params, close } = await setup();
  const release = vi.fn(async () => {});
  await using change = await planMetroForward({
    ...params,
    port: 8086,
    exclusive: true,
    start: async (port) => {
      expect(close).toHaveBeenCalledTimes(1);
      expect(port).toBe(8086);
      return release;
    },
  });
  const previous = await change.finish(true);
  change.commit();
  await using manual = await planMetroForward({ previous, deviceId: params.deviceId });
  expect(await manual.finish(true)).toBeUndefined();
  manual.commit();
  expect(release).toHaveBeenCalledTimes(1);
});

test('unsupported providers and tunnel failures fail during preparation', async () => {
  const { params, close } = await setup();
  await expect(planMetroForward({ ...params, start: undefined })).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  await expect(
    planMetroForward({
      ...params,
      port: 9999,
      start: async () => {
        throw new Error('in use');
      },
    }),
  ).rejects.toThrow('in use');
  expect(close).not.toHaveBeenCalled();
});
