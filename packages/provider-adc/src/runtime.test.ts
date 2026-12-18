import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import * as adbModule from './adb.ts';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { afterEach, expect, it, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { adcClient, credentials } from './client.ts';
import { createRegistration } from './runtime.ts';
import { connectAdb } from './tunnel.ts';

vi.mock('./tunnel.ts', () => ({ connectAdb: vi.fn() }));
const lease: DeviceLease = {
  leaseId: 'session-one',
  tenantId: 'tenant',
  runId: 'run',
  backend: 'android-instance',
  leaseProvider: 'adc',
  createdAt: 1,
  expiresAt: 1000,
  heartbeatAt: 1,
};
const url = 'wss://adc.test/v2/leases/a0000000-0000-4000-8000-000000000001/adb';
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('attaches an Android TV and closes only its local tunnel', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const close = vi.fn(async () => {});
  vi.mocked(connectAdb).mockResolvedValue({
    serial: '127.0.0.1:1234',
    closed: new AbortController().signal,
    socketSpec: 'localfilesystem:/test',
    close,
  });
  const config = credentials({
    ADC_API_URL: 'https://adc.test',
    ADC_LEASE_TOKEN: 'lease-token',
    ADC_ADB_WEBSOCKET_URL: url,
  });
  const { runtime, platformModule } = createRegistration(
    config,
    {},
    {
      createLeaseInteractor: vi.fn(),
      getForegroundApp: vi.fn(),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
    },
  );
  expect(platformModule.owner.provider).toBe('adc');
  const result = await runtime.leaseLifecycle.allocate?.(lease, { flags: { target: 'tv' } });
  expect(result).toMatchObject({
    device: { target: 'tv', id: '127.0.0.1:1234' },
  });
  const request = { leaseProvider: 'adc', leaseId: lease.leaseId };
  const visible = await runtime.deviceInventoryProvider(request);
  expect(visible).toEqual([result?.device]);
  const device = visible?.[0];
  if (!device) throw new Error('Expected a live device.');
  expect(runtime.ownsDevice(device)).toBe(true);

  const foreign = await runtime.deviceInventoryProvider({ ...request, leaseProvider: 'other' });
  expect(foreign).toBeNull();
  const ios = await runtime.deviceInventoryProvider({ ...request, platform: 'ios' });
  expect(ios).toEqual([]);
  const release = await runtime.leaseLifecycle.release?.(lease);
  expect(release).toEqual({ release: 'confirmed' });
  expect(runtime.ownsDevice(device)).toBe(false);
  expect(runtime.getInteractor(device)).toBeUndefined();
  const afterRelease = await runtime.deviceInventoryProvider(request);
  expect(afterRelease).toEqual([]);
  expect(close).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { target: 'mobile', stderr: '', available: true },
  { target: 'tv', stderr: 'No shell command implementation.', available: false },
] as const)(
  'appstate on the leased $target completes while clipboard inspection is stalled and clipboard admission can retry',
  async ({ target, stderr, available }) => {
    let failProbe!: (reason: Error) => void;
    const stalled = new Promise<never>((_, reject) => {
      failProbe = reject;
    });
    const exec = vi
      .fn()
      .mockReturnValueOnce(stalled)
      .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr });
    const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec });
    const config = credentials({
      ADC_LEASE_TOKEN: 'lease',
      ADC_ADB_WEBSOCKET_URL: url,
      ADC_API_URL: 'https://adc.test',
    });
    vi.mocked(connectAdb).mockResolvedValueOnce({
      serial: 'localfilesystem:/test-device',
      socketSpec: 'localfilesystem:/test-server',
      closed: new AbortController().signal,
      close: async () => {},
    });
    const readSetting = vi.fn().mockResolvedValue({});
    const android = {
      createLeaseInteractor: vi.fn().mockReturnValue({ readSetting }),
      getForegroundApp: vi.fn().mockResolvedValue({ appId: 'com.example.foreground' }),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
    };
    const { runtime, platformModule } = createRegistration(config, {}, android);
    try {
      await runtime.leaseLifecycle.allocate!(lease, { flags: { target } });
      const devices = await runtime.deviceInventoryProvider({
        leaseProvider: 'adc',
        leaseId: lease.leaseId,
      });
      const device = devices?.[0];
      if (!device) throw new Error('Expected the leased device.');
      const host = new Proxy({} as PlatformRuntimeHost, {
        get() {
          throw new Error('The lease must use its own ADB provider.');
        },
      });
      const owner = await platformModule.loadRuntime(host);
      const scope = {
        signal: new AbortController().signal,
        diagnostics: { emit: vi.fn() },
        progress: { report: vi.fn() },
      };
      const inspectAndRunAppState = async () => {
        const facts = await owner.inspectFacts(device, ['appState']);
        expect(facts.operations.appState.available).toBe(true);
        expect(facts.operations.readClipboard.available).toBe(false);
        const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
        return await binding.operations.appState?.();
      };
      const cold = await inspectAndRunAppState();
      expect(cold?.package).toBe('com.example.foreground');
      expect(exec).not.toHaveBeenCalled();
      const settings = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
      await settings.operations.readSetting?.({ setting: 'text-size' });
      expect(readSetting).toHaveBeenCalledWith('text-size');
      expect(settings.operations.setSetting).toBeUndefined();

      const reading = owner.inspectFacts(device, ['readClipboard']);
      const writing = owner.inspectFacts(device, ['writeClipboard']);
      const pending = await inspectAndRunAppState();
      expect(pending?.package).toBe('com.example.foreground');
      expect(exec).toHaveBeenCalledTimes(1);

      failProbe(new Error('device offline'));
      const [unknown, joined] = await Promise.all([reading, writing]);
      expect(joined.operations.writeClipboard.available).toBe(false);
      expect(unknown.operations.readClipboard.available).toBe(false);
      expect(unknown.operations.writeClipboard.available).toBe(false);
      const facts = await owner.inspectFacts(device, ['writeClipboard']);
      // The ADC lease claims no test IME, so the read refuses on its typed route fact however
      // the shell probe answered (#2685); the write keeps the probe's verdict.
      expect(facts.operations.readClipboard).toMatchObject({
        available: false,
        reason: 'android_clipboard_read_route_unavailable',
      });
      expect(facts.operations.writeClipboard.available).toBe(available);
      const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
      expect(binding.facts.operations.readClipboard).toEqual(facts.operations.readClipboard);
      expect(binding.operations.readClipboard).toBeUndefined();
      expect(binding.operations.writeClipboard !== undefined).toBe(available);
      expect(exec).toHaveBeenCalledTimes(2);
    } finally {
      provider.mockRestore();
      await runtime.leaseLifecycle.release!(lease);
    }
  },
);

it('passes each request signal and app identity to the leased interactor', async () => {
  vi.mocked(connectAdb).mockResolvedValueOnce({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: new AbortController().signal,
    close: async () => {},
  });
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const createLeaseInteractor = vi.fn().mockReturnValue({ readSetting: vi.fn(), type: vi.fn() });
  const { runtime, platformModule } = createRegistration(
    config,
    {},
    {
      createLeaseInteractor,
      getForegroundApp: vi.fn(),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
    },
  );
  try {
    await runtime.leaseLifecycle.allocate!(lease);
    const devices = await runtime.deviceInventoryProvider({
      leaseProvider: 'adc',
      leaseId: lease.leaseId,
    });
    const device = devices?.[0];
    if (!device) throw new Error('Expected the leased device.');
    const owner = await platformModule.loadRuntime({} as PlatformRuntimeHost);
    const bind = (signal: AbortSignal) =>
      owner.bind({
        device,
        intent: { kind: 'ordinary' },
        scope: { signal, diagnostics: { emit: vi.fn() }, progress: { report: vi.fn() } },
      });
    const first = new AbortController();
    const settings = await bind(first.signal);
    await settings.operations.readSetting?.({ setting: 'text-size' });
    expect(createLeaseInteractor.mock.lastCall?.[2]?.signal).toBe(first.signal);
    first.abort();

    const second = new AbortController();
    const typing = await bind(second.signal);
    const appBundleId = 'com.example.app';
    await typing.operations.typeText?.({ text: 'abc', delayMs: 0, options: { appBundleId } });
    expect(createLeaseInteractor.mock.lastCall?.[2]?.signal).toBe(second.signal);
    expect(createLeaseInteractor.mock.lastCall?.[2]?.appBundleId).toBe(appBundleId);
  } finally {
    await runtime.leaseLifecycle.release!(lease);
  }
});

it('releases a direct ADC booking when its tunnel fails', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    requests.push(`${init.method} ${input.pathname}`);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const body = input.pathname.endsWith('/access')
      ? { token: 'lease', websocket_url: url }
      : { id: 'a0000000-0000-4000-8000-000000000001', status: 'active' };
    return Response.json(body);
  });
  vi.mocked(connectAdb).mockRejectedValue(new Error('ADB unavailable'));
  const config = credentials({ ADC_API_KEY: 'workspace', ADC_API_URL: 'https://adc.test' });
  const { runtime, platformModule } = createRegistration(
    config,
    {},
    {
      createLeaseInteractor: vi.fn(),
      getForegroundApp: vi.fn(),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
    },
  );
  expect(platformModule.owner.provider).toBe('adc');
  await expect(runtime.leaseLifecycle.allocate?.(lease)).rejects.toThrow('ADB unavailable');
  expect(requests).toEqual([
    'POST /v2/leases',
    'POST /v2/leases/a0000000-0000-4000-8000-000000000001/access',
    'DELETE /v2/leases/a0000000-0000-4000-8000-000000000001',
  ]);
});

it('only recovers a booking that echoes the requested idempotency key', async () => {
  const unrelated = { id: 'foreign', status: 'active' };
  const expected = {
    id: 'a0000000-0000-4000-8000-000000000001',
    status: 'active',
    idempotency_key: 'mine',
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ leases: [unrelated] }))
    .mockResolvedValueOnce(Response.json({ leases: [unrelated, expected] }));
  vi.stubGlobal('fetch', fetch);
  const client = adcClient({ kind: 'direct', origin: new URL('https://adc.test'), key: 'key' });
  await expect(client.find('mine')).resolves.toBeUndefined();
  await expect(client.find('mine')).resolves.toBe('a0000000-0000-4000-8000-000000000001');
});

it('reserves one broker device before dialing and frees it when the endpoint closes', async () => {
  const closed = new AbortController();
  const close = vi.fn(async () => {});
  type Tunnel = Awaited<ReturnType<typeof connectAdb>>;
  let finish!: (tunnel: Tunnel) => void;
  const pending = new Promise<Tunnel>((resolve) => {
    finish = resolve;
  });
  vi.mocked(connectAdb).mockReturnValueOnce(pending);
  const config = credentials({
    ADC_API_URL: 'https://adc.test',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_LEASE_TOKEN: 'scoped',
  });
  const host = {
    createLeaseInteractor: vi.fn(),
    getForegroundApp: vi.fn(),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
  };
  const { runtime } = createRegistration(config, {}, host);
  const first = runtime.leaseLifecycle.allocate!(lease);
  const other = { ...lease, leaseId: 'other-session' };
  await expect(runtime.leaseLifecycle.allocate!(other)).rejects.toMatchObject({
    code: 'DEVICE_IN_USE',
  });
  expect(connectAdb).toHaveBeenCalledOnce();
  finish({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: closed.signal,
    close,
  });
  const ready = await first;
  expect(ready).not.toHaveProperty('providerSessionId');
  closed.abort();
  const devices = await runtime.deviceInventoryProvider({
    leaseProvider: 'adc',
    leaseId: lease.leaseId,
  });
  expect(devices).toEqual([]);
  await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
    details: { reason: LEASE_REASONS.instanceEnded.reason },
  });
  expect(connectAdb).toHaveBeenCalledOnce();
  await expect(runtime.leaseLifecycle.heartbeat!(lease)).rejects.toMatchObject({
    details: { reason: LEASE_REASONS.instanceEnded.reason },
  });
  await runtime.leaseLifecycle.release!(lease);
  expect(close).toHaveBeenCalledOnce();
});

it('keeps an ambiguous create pending and recovers its confirmed ADC booking after restart', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const id = 'a0000000-0000-4000-8000-000000000001';
  const config = credentials({ ADC_API_KEY: 'workspace', ADC_API_URL: 'https://adc.test' });
  const host = {
    createLeaseInteractor: vi.fn(),
    getForegroundApp: vi.fn(),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
  };
  const { runtime } = createRegistration(config, {}, host);
  const beforeCreate = vi.fn();
  const rented = vi.fn();
  fetch
    .mockRejectedValueOnce(new Error('disconnected'))
    .mockImplementation(async () => Response.json({ leases: [] }));
  await expect(
    runtime.leaseLifecycle.allocate!(lease, { rental: { beforeCreate, rented } }),
  ).rejects.toThrow();
  const key = beforeCreate.mock.calls[0]?.[0];
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.parse(fetch.mock.calls[0]![1].body).idempotency_key).toBe(key);
  expect(rented).not.toHaveBeenCalled();
  expect(await runtime.leaseLifecycle.release!(lease)).toMatchObject({ release: 'unknown' });
  const restarted = createRegistration(config, {}, host).runtime;
  const record = vi.fn();
  const recover = () =>
    restarted.leaseLifecycle.recoverRental!(lease, { reconciliationKey: key }, record);
  expect(await recover()).toBe(false);
  fetch.mockResolvedValueOnce(
    Response.json({ leases: [{ id, status: 'active', idempotency_key: key }] }),
  );
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await recover()).toBe(true);
  expect(record).toHaveBeenCalledWith(id);
  expect(fetch.mock.lastCall?.[0].pathname).toBe('/v2/leases/' + id);
  expect(fetch.mock.lastCall?.[1].method).toBe('DELETE');
});

it.each([402, 429])(
  'clears a rejected booking (HTTP %i) without trying to recover it',
  async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal('fetch', fetch);
    const config = credentials({ ADC_API_KEY: 'workspace', ADC_API_URL: 'https://adc.test' });
    const host = {
      createLeaseInteractor: vi.fn(),
      getForegroundApp: vi.fn(),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
    };
    const { runtime } = createRegistration(config, {}, host);
    await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
      details: { httpStatus: status },
    });
    await expect(runtime.leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('reads frames, memory and heap snapshots through the lease ADB and refuses native captures', async () => {
  const exec = vi.fn();
  const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec });
  vi.mocked(connectAdb).mockResolvedValueOnce({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: new AbortController().signal,
    close: async () => {},
  });
  const perfFrames = vi.fn().mockResolvedValue({ metric: { available: true } });
  const perfMemorySample = vi.fn().mockResolvedValue({ metric: { available: true } });
  const perfMemorySnapshot = vi.fn().mockResolvedValue({ artifact: { available: true } });
  const android = {
    createLeaseInteractor: vi.fn(),
    getForegroundApp: vi.fn(),
    bindDeployment: vi.fn(),
    bindPerformance: vi
      .fn()
      .mockResolvedValue({ perfFrames, perfMemorySample, perfMemorySnapshot }),
  };
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const { runtime, platformModule } = createRegistration(config, {}, android);
  try {
    await runtime.leaseLifecycle.allocate!(lease, { flags: { target: 'mobile' } });
    const [device] =
      (await runtime.deviceInventoryProvider({ leaseProvider: 'adc', leaseId: lease.leaseId })) ??
      [];
    if (!device) throw new Error('Expected the leased device.');
    const perfHost = { android: {} };
    const host = { perf: perfHost } as unknown as PlatformRuntimeHost;
    const owner = await platformModule.loadRuntime(host);
    const facts = await owner.inspectFacts(device, ['perfFrames']);
    expect(facts.operations.perfFrames.available).toBe(true);
    expect(facts.operations.perfMemorySample.available).toBe(true);
    expect(facts.operations.perfMemorySnapshot.available).toBe(true);
    expect(facts.operations.perfNativeCaptureStart).toEqual({
      available: false,
      reason: 'unsupported-provider-mode',
      hint: 'Simpleperf and Perfetto captures are unavailable on ADC devices.',
    });
    expect(facts.operations.perfProfileReport).toEqual({
      available: false,
      reason: 'unsupported-provider-mode',
      hint: 'Simpleperf profile reports are unavailable on ADC devices, which record no profiles.',
    });
    const scope = {
      signal: new AbortController().signal,
      diagnostics: { emit: vi.fn() },
      progress: { report: vi.fn() },
    };
    const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
    expect(android.bindPerformance).not.toHaveBeenCalled();
    expect(binding.operations.perfNativeCaptureStart).toBeUndefined();
    const input = { appId: 'com.example.app' };
    await expect(binding.operations.perfFrames?.(input)).resolves.toEqual({
      metric: { available: true },
    });
    await binding.operations.perfMemorySample?.(input);
    const snapshot = { ...input, artifactsDir: '/artifacts' };
    await binding.operations.perfMemorySnapshot?.(snapshot);
    expect(perfFrames).toHaveBeenCalledWith(input);
    expect(perfMemorySample).toHaveBeenCalledWith(input);
    expect(perfMemorySnapshot).toHaveBeenCalledWith(snapshot);
    const [boundDevice, adb, androidPerfHost, boundOwner] = android.bindPerformance.mock.calls[0]!;
    expect(boundDevice).toBe(device);
    expect(adb.exec).toBe(exec);
    expect(androidPerfHost).toBe(perfHost.android);
    expect(boundOwner).toBe(owner.owner);
  } finally {
    provider.mockRestore();
    await runtime.leaseLifecycle.release!(lease);
  }
});
