import { afterEach, expect, it, vi } from 'vitest';
import { credentials } from './client.ts';
import { createRegistration } from './runtime.ts';
import { prepareAdb } from './tunnel.ts';
import { fakeAndroidHost, lease, url } from './__tests__/runtime-fixtures.ts';

vi.mock('./tunnel.ts', () => ({ prepareAdb: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function directBooking(deleteStatuses = [204]) {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    requests.push(`${init.method} ${input.pathname}`);
    if (init.method === 'DELETE')
      return new Response(null, { status: deleteStatuses.shift() ?? 500 });
    const body = input.pathname.endsWith('/access')
      ? { token: 'lease', websocket_url: url }
      : { id: 'a0000000-0000-4000-8000-000000000001', status: 'active' };
    return Response.json(body);
  });
  const android = fakeAndroidHost();
  const config = credentials({ ADC_API_KEY: 'workspace', ADC_API_URL: 'https://adc.test' });
  return { ...createRegistration(config, {}, android), requests, android };
}

it('releases a direct ADC booking when its tunnel fails', async () => {
  vi.mocked(prepareAdb).mockRejectedValue(new Error('ADB unavailable'));
  const { runtime, platformModule, requests } = directBooking();
  expect(platformModule.owner.provider).toBe('adc');
  await expect(runtime.leaseLifecycle.allocate?.(lease)).rejects.toThrow('ADB unavailable');
  expect(requests).toEqual([
    'POST /v2/leases',
    'POST /v2/leases/a0000000-0000-4000-8000-000000000001/access',
    'DELETE /v2/leases/a0000000-0000-4000-8000-000000000001',
  ]);
});

function mockTunnel(connect: () => Promise<void> = async () => {}) {
  const closed = new AbortController();
  const close = vi.fn(async () => closed.abort());
  vi.mocked(prepareAdb).mockResolvedValueOnce({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    connect,
    closed: closed.signal,
    close: async () => {
      if (!closed.signal.aborted) await close();
    },
  });
  return close;
}

async function finishLateTunnel(
  pending: PromiseWithResolvers<Awaited<ReturnType<typeof prepareAdb>>>,
) {
  const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('cleanup failed'));
  pending.resolve({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    connect: async () => {},
    closed: new AbortController().signal,
    close,
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(close).toHaveBeenCalledTimes(2);
}

it('keeps cleanup owed when tunnel preparation outlasts the start deadline', async () => {
  vi.useFakeTimers();
  try {
    const { runtime, requests } = directBooking();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof prepareAdb>>>();
    vi.mocked(prepareAdb).mockReturnValueOnce(pending.promise);
    const allocation = expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
    });
    await vi.advanceTimersByTimeAsync(180_001);
    await allocation;
    expect(prepareAdb).toHaveBeenCalledOnce();
    expect(requests.at(-1)).toMatch(/^DELETE /);
    await finishLateTunnel(pending);
    expect(requests).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it('frees the attached owner after a late tunnel is cleaned up', async () => {
  vi.useFakeTimers();
  try {
    const config = credentials({
      ADC_API_URL: 'https://adc.test',
      ADC_LEASE_TOKEN: 'lease',
      ADC_ADB_WEBSOCKET_URL: url,
    });
    const {
      runtime: { leaseLifecycle },
    } = createRegistration(config, {}, fakeAndroidHost());
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof prepareAdb>>>();
    vi.mocked(prepareAdb).mockReturnValueOnce(pending.promise);
    const allocation = expect(leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(prepareAdb).toHaveBeenCalledOnce();
    const release = leaseLifecycle.release!(lease);
    await vi.advanceTimersByTimeAsync(180_001);
    await allocation;
    await expect(release).resolves.toMatchObject({ release: 'unknown' });
    const next = { ...lease, leaseId: 'session-two' };
    await expect(leaseLifecycle.allocate!(next)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    await finishLateTunnel(pending);
    mockTunnel();
    await expect(leaseLifecycle.allocate!(next)).resolves.toHaveProperty('device');
    await expect(leaseLifecycle.release!(next)).resolves.toEqual({ release: 'confirmed' });
  } finally {
    vi.useRealTimers();
  }
});

it('preserves the readiness error and retries failed tunnel cleanup', async () => {
  const failure = new Error('ADB readiness failed');
  const close = mockTunnel(async () => {
    throw failure;
  }).mockRejectedValueOnce(new Error('cleanup failed'));
  const { runtime, android, requests } = directBooking();
  await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toBe(failure);
  expect(close).toHaveBeenCalledTimes(2);
  expect(android.createAdbRoute).not.toHaveBeenCalled();
  expect(requests.slice(2)).toEqual(['DELETE /v2/leases/a0000000-0000-4000-8000-000000000001']);
});

it('keeps the readiness error as the cause while cleanup remains pending', async () => {
  const failure = new Error('ADB readiness failed');
  const close = mockTunnel(async () => {
    throw failure;
  })
    .mockRejectedValueOnce(new Error('initial close failed'))
    .mockRejectedValueOnce(new Error('stop failed'));
  const { runtime } = directBooking();
  await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
    message: 'ADC lease cleanup is still pending.',
    cause: failure,
  });
  await expect(runtime.leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
  expect(close).toHaveBeenCalledTimes(3);
});

it('retries failed tunnel cleanup when the caller cancels during readiness', async () => {
  const caller = new AbortController();
  const close = mockTunnel(async () => caller.abort()).mockRejectedValueOnce(
    new Error('cleanup failed'),
  );
  const { runtime, android } = directBooking();
  await expect(
    runtime.leaseLifecycle.allocate!(lease, { signal: caller.signal }),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  await expect(runtime.leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
  expect(close).toHaveBeenCalledTimes(2);
  expect(android.createAdbRoute).not.toHaveBeenCalled();
});

it('closes the direct tunnel and booking when route setup throws', async () => {
  const close = mockTunnel();
  const { runtime, android, requests } = directBooking();
  android.createAdbRoute.mockImplementationOnce(() => {
    throw new Error('route failed');
  });
  await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toThrow('route failed');
  expect(android.closeAdbRoute).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  await expect(runtime.leaseLifecycle.heartbeat!(lease)).resolves.toBeUndefined();
  expect(requests.slice(2)).toEqual(['DELETE /v2/leases/a0000000-0000-4000-8000-000000000001']);
});

it('retries a failed direct DELETE without closing the route or tunnel twice', async () => {
  const close = mockTunnel();
  const { runtime, android, requests } = directBooking([503, 204]);
  const { leaseLifecycle } = runtime;
  await leaseLifecycle.allocate!(lease);
  await expect(leaseLifecycle.release!(lease)).resolves.toMatchObject({ release: 'unknown' });
  expect(android.closeAdbRoute).toHaveBeenCalledBefore(close);
  expect(close).toHaveBeenCalledOnce();
  await expect(leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
  expect(requests.slice(2)).toEqual(
    Array(2).fill('DELETE /v2/leases/a0000000-0000-4000-8000-000000000001'),
  );
  expect(android.closeAdbRoute).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('retries local cleanup without repeating a confirmed DELETE', async () => {
  const close = mockTunnel().mockRejectedValueOnce(new Error('cleanup failed'));
  const { runtime, android, requests } = directBooking();
  const { leaseLifecycle } = runtime;
  await leaseLifecycle.allocate!(lease);
  await expect(leaseLifecycle.release!(lease)).resolves.toMatchObject({ release: 'unknown' });
  await expect(leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
  expect(requests.slice(2)).toEqual(['DELETE /v2/leases/a0000000-0000-4000-8000-000000000001']);
  expect(android.closeAdbRoute).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(2);
});
