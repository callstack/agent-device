import { expect, test, vi } from 'vitest';
import { ANDROID_EMULATOR, IOS_SIMULATOR } from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { makeSessionStore } from './__tests__/session-open-runtime.fixtures.ts';
import { planMetroForward } from './session-metro-forward.ts';

const localMetro = (metroPort: number) => ({ metroHost: 'localhost', metroPort });
const limrunIos: DeviceInfo = {
  ...IOS_SIMULATOR,
  platform: 'apple',
  appleOs: 'ios',
  id: 'limrun:ios:lease-a',
};

async function setup(device: DeviceInfo = ANDROID_EMULATOR, provider = false) {
  const close = vi.fn(async () => {});
  const start = vi.fn(async () => close);
  const params = {
    device,
    provider,
    replace: true,
    store: makeSessionStore(),
    metroReverse: true,
    runtime: localMetro(8085),
    start,
  };
  const first = await planMetroForward(params);
  const previous = first.finish();
  await first.commit();
  await first.releaseUncommitted();
  return { params: { ...params, previous }, close };
}

test('reuses one port and rolls back only the failed replacement', async () => {
  const { params, close } = await setup();
  const repeat = await planMetroForward(params);
  const previous = repeat.finish();
  await repeat.commit();
  expect(params.start).toHaveBeenCalledTimes(1);
  const replacement = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    previous,
    runtime: localMetro(9999),
    start: async () => replacement,
  });
  expect(change.report).toEqual({ metroForwardedPort: 9999 });
  await change.releaseUncommitted();
  expect(replacement).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await previous?.close();
  await previous?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test.each([8085, undefined])(
  'switching devices retires the previous route with port %s',
  async (port) => {
    const { params, close } = await setup();
    const change = await planMetroForward({
      ...params,
      device: { ...params.device, id: 'second' },
      runtime: port ? localMetro(port) : undefined,
    });
    const next = change.finish();
    expect(close).not.toHaveBeenCalled();
    await change.commit();
    expect(next?.deviceId).toBe(port ? 'second' : undefined);
    expect(close).toHaveBeenCalledTimes(1);
    expect(params.start).toHaveBeenCalledTimes(port ? 2 : 1);
  },
);

test('switches the single iOS tunnel before binding and releases it on manual routing', async () => {
  const { params, close } = await setup(limrunIos, true);
  const release = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    runtime: localMetro(8086),
    start: async (port) => {
      expect(close).toHaveBeenCalledTimes(1);
      expect(port).toBe(8086);
      return release;
    },
  });
  const previous = change.finish();
  await change.commit();
  const manual = await planMetroForward({
    ...params,
    previous,
    metroReverse: false,
  });
  expect(manual.routePort).toBe(8085);
  expect(manual.finish()).toBeUndefined();
  expect(release).not.toHaveBeenCalled();
  await manual.commit();
  expect(release).toHaveBeenCalledTimes(1);
});

test('local Apple simulators reach localhost without a provider tunnel', async () => {
  const start = vi.fn(async () => async () => {});
  const local = await planMetroForward({
    device: IOS_SIMULATOR,
    provider: false,
    replace: true,
    store: makeSessionStore(),
    metroReverse: true,
    runtime: localMetro(8085),
    start,
  });
  expect(local.report).toEqual({});
  expect(start).not.toHaveBeenCalled();
});

test('unsupported providers and tunnel failures fail during preparation', async () => {
  const { params, close } = await setup();
  await expect(planMetroForward({ ...params, start: undefined })).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  await expect(
    planMetroForward({
      ...params,
      runtime: localMetro(9999),
      start: async () => {
        throw new Error('in use');
      },
    }),
  ).rejects.toThrow('in use');
  expect(close).not.toHaveBeenCalled();
});

test.each([false, undefined])(
  'only an opted-out port suppresses URL reverse without a route (%s)',
  async (metroReverse) => {
    const forward = await planMetroForward({
      store: makeSessionStore(),
      device: ANDROID_EMULATOR,
      provider: true,
      replace: true,
      positionals: ['http://localhost:8085'],
      runtime: localMetro(8085),
      metroReverse,
    });
    expect(forward.routePort).toBe(metroReverse === false ? 8085 : undefined);
    expect(forward.finish()).toBeUndefined();
    expect(forward.report).toEqual({});
  },
);

test('changing Metro retains the case-insensitive URL endpoint through dispatch and transfers only on success', async () => {
  const { params, close } = await setup();
  const release = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    positionals: ['demo'],
    runtime: { ...localMetro(8086), launchUrl: 'exp://LOCALHOST:8085/page' },
    start: async () => release,
  });
  expect(change.routePort).toBe(8085);
  expect(close).not.toHaveBeenCalled();
  const next = change.finish();
  await change.commit();
  expect(close).not.toHaveBeenCalled();
  expect(next?.activePort).toBe(8086);
  await next?.close();
  expect(close).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
});

test('a launch URL alone keeps the matching Metro lease', async () => {
  const { params, close } = await setup();
  const next = await planMetroForward({
    ...params,
    metroReverse: undefined,
    runtime: { launchUrl: 'exp://LOCALHOST:8085/page' },
  });
  expect(next.routePort).toBe(8085);
  const retained = next.finish();
  await next.commit();
  expect(close).not.toHaveBeenCalled();
  await retained?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test('a failed tunnel start reports the route released before binding', async () => {
  const { params, close } = await setup(limrunIos, true);
  await expect(
    planMetroForward({
      ...params,
      runtime: localMetro(8086),
      start: async () => {
        throw new Error('bind failed');
      },
    }),
  ).rejects.toMatchObject({
    message: 'bind failed',
    details: { reason: 'metro_route_replacement_lost', lostPort: 8085, requestedPort: 8086 },
  });
  expect(params.previous?.activePort).toBeUndefined();
  await params.previous?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test('retrying a failed retirement leaves the promoted URL port alone', async () => {
  const { params, close } = await setup();
  const second = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
  const mixed = await planMetroForward({
    ...params,
    runtime: { ...localMetro(8086), launchUrl: 'http://localhost:8085' },
    start: async () => second,
  });
  const previous = mixed.finish();
  await mixed.commit();
  const promote = await planMetroForward({ ...params, previous });
  const next = promote.finish();
  await promote.commit();
  await params.store.retryMetroCleanup(params.device.id);
  expect(second).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
  await next?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test('a failed launch after a single-route swap reports the route it lost', async () => {
  const { close, params } = await setup(limrunIos, true);
  const failure = new Error('launch failed');
  const rollback = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    runtime: localMetro(9999),
    start: async () => rollback,
  });
  // The swap closes the previous tunnel as the new one starts.
  expect(close).toHaveBeenCalledTimes(1);
  await expect(change.releaseUncommitted(failure)).rejects.toMatchObject({
    message: 'launch failed',
    details: {
      reason: 'metro_route_replacement_lost',
      lostPort: 8085,
      requestedPort: 9999,
    },
  });
  expect(rollback).toHaveBeenCalledTimes(1);
});

test('a returned refusal after a single-route swap also names the lost route', async () => {
  const { close, params } = await setup(limrunIos, true);
  const rollback = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    runtime: localMetro(9999),
    start: async () => rollback,
  });
  expect(close).toHaveBeenCalledTimes(1);
  const refusal = {
    ok: false as const,
    error: {
      code: 'COMMAND_FAILED',
      message: 'recording refused',
      details: { reason: 'recording_refused' },
    },
  };
  await expect(change.releaseUncommitted(undefined, refusal)).rejects.toMatchObject({
    message: 'recording refused',
    details: {
      reason: 'recording_refused',
      metroRouteReason: 'metro_route_replacement_lost',
      lostPort: 8085,
      requestedPort: 9999,
    },
  });
  expect(rollback).toHaveBeenCalledTimes(1);
});

test('a single-route swap that also fails its rollback still names the lost route', async () => {
  const { close, params } = await setup(limrunIos, true);
  const rollback = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
  const change = await planMetroForward({
    ...params,
    runtime: localMetro(9999),
    start: vi.fn(async () => rollback),
  });
  expect(close).toHaveBeenCalledTimes(1);
  await expect(change.releaseUncommitted(new Error('launch failed'))).rejects.toMatchObject({
    message: 'launch failed',
    details: {
      reason: 'metro_route_replacement_lost',
      lostPort: 8085,
      requestedPort: 9999,
      metroCleanupError: 'offline',
    },
  });
  await params.store.retryMetroCleanup(limrunIos.id);
  expect(rollback).toHaveBeenCalledTimes(2);
});

test('a multi-route transport keeps its old route through a failed launch', async () => {
  const { close, params } = await setup(ANDROID_EMULATOR, false);
  const failure = new Error('launch failed');
  const rollback = vi.fn(async () => {});
  const change = await planMetroForward({
    ...params,
    runtime: localMetro(9999),
    start: async () => rollback,
  });
  // The failed replacement is released without cleanup error; the old adb reverse is
  // never closed, so the session keeps its previous forward.
  await expect(change.releaseUncommitted(failure)).resolves.toBeUndefined();
  expect(close).not.toHaveBeenCalled();
  expect(rollback).toHaveBeenCalledTimes(1);
});

test('a failed replacement keeps the URL port available for promotion back to Metro', async () => {
  const { params, close } = await setup();
  const second = vi.fn(async () => {});
  const mixed = await planMetroForward({
    ...params,
    runtime: { ...localMetro(8086), launchUrl: 'http://localhost:8085' },
    start: async () => second,
  });
  const previous = mixed.finish();
  await mixed.commit();
  const rollback = vi.fn(async () => {});
  const failed = await planMetroForward({
    ...params,
    previous,
    runtime: localMetro(8087),
    start: async () => rollback,
  });
  await failed.releaseUncommitted();
  expect(rollback).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  const promote = await planMetroForward({ ...params, previous });
  const next = promote.finish();
  await promote.commit();
  expect(params.start).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await next?.close();
  expect(close).toHaveBeenCalledTimes(1);
});

const runAsReason = 'android_run_as_unavailable';
test.each([
  { name: 'device-wide refusal on 8081', reason: runAsReason, port: 8081, metroReverse: true },
  { name: 'device-wide refusal on 8097', reason: runAsReason, port: 8097, metroReverse: true },
  { name: 'package refusal on 8081', reason: undefined, port: 8081, metroReverse: true },
  { name: 'manual routing on 8081', reason: runAsReason, port: 8081, metroReverse: false },
])('a run-as $name skips preferences only for a forward on 8081', async (row) => {
  const start = vi.fn(async () => async () => {});
  const plan = await planMetroForward({
    device: ANDROID_EMULATOR,
    provider: false,
    replace: true,
    store: makeSessionStore(),
    metroReverse: row.metroReverse,
    runtime: localMetro(row.port),
    start,
  });
  const refusal = Object.assign(new Error('run-as failed'), { details: { reason: row.reason } });
  const apply = plan.skipDefaultPortPreferences(async () => {
    throw refusal;
  });
  const skipped = row.reason === runAsReason && row.port === 8081 && row.metroReverse;
  if (!skipped) {
    await expect(apply?.({ values: {} })).rejects.toBe(refusal);
    expect(plan.report).not.toHaveProperty('metroPreferencesNotWritten');
    return;
  }
  await apply?.({ values: {} });
  expect(plan.report).toEqual({
    metroForwardedPort: 8081,
    metroPreferencesNotWritten: { reason: runAsReason },
  });
  expect(start.mock.calls).toEqual([[8081]]);
});

test('stored hints alone do not prove a default forward', async () => {
  const { params } = await setup();
  const next = await planMetroForward({
    ...params,
    replace: false,
    runtime: localMetro(8081),
    metroReverse: undefined,
  });
  const refusal = Object.assign(new Error('run-as failed'), { details: { reason: runAsReason } });
  const apply = next.skipDefaultPortPreferences(async () => {
    throw refusal;
  });
  await expect(apply?.({ values: {} })).rejects.toBe(refusal);
  await params.previous?.close();
});
