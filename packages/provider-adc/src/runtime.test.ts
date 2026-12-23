import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import * as adbModule from './adb.ts';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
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
const PERF_OPERATIONS = [
  'perfFrames',
  'perfMemorySample',
  'perfMemorySnapshot',
  'perfNativeCaptureStart',
  'perfNativeCaptureReattach',
  'perfNativeCaptureCleanup',
  'perfProfileReport',
] as const;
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
      createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
      closeAdbRoute: vi.fn(async () => {}),
      getForegroundApp: vi.fn(),
      bindRuntimeHints: vi.fn().mockReturnValue({}),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
      bindAppLogs: vi.fn(),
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

it('forwards Metro through the attached ADC lease and returns its cleanup', async () => {
  const closed = new AbortController();
  const serial = 'localfilesystem:/metro-device';
  vi.mocked(connectAdb).mockResolvedValueOnce({
    serial,
    socketSpec: 'localfilesystem:/metro-server',
    closed: closed.signal,
    close: async () => {},
  });
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const release = vi.fn(async () => {});
  const hints = {
    forward: vi.fn<StartMetroForward>().mockResolvedValue(release),
    prepare: vi.fn(async (input) => input),
    applyRuntimeHints: vi.fn(),
    clearRuntimeHints: vi.fn(),
  };
  const open = vi.fn();
  const android = {
    createLeaseInteractor: vi.fn().mockReturnValue({ open }),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindDeployment: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue(hints),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  };
  const { runtime, platformModule } = createRegistration(config, {}, android);
  try {
    await runtime.leaseLifecycle.allocate!(lease, { flags: { target: 'mobile' } });
    const [device] =
      (await runtime.deviceInventoryProvider({ leaseProvider: 'adc', leaseId: lease.leaseId })) ??
      [];
    if (!device) throw new Error('Expected the leased device.');
    const owner = await platformModule.loadRuntime({} as PlatformRuntimeHost);
    const scope = {
      signal: new AbortController().signal,
      diagnostics: { emit: vi.fn() },
      progress: { report: vi.fn() },
    };
    const { operations, facts } = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
    expect(facts.operations.applyRuntimeHints.available).toBe(true);
    expect(facts.operations.clearRuntimeHints.available).toBe(true);
    const app = 'com.example.demo';
    const prepared = await operations.prepareApplicationOpen!({
      target: app,
      surface: 'app',
      hasExistingSession: true,
      prewarmRunnerOnColdBoot: false,
      execution: {},
    });
    if (!prepared) throw new Error('Expected Metro forwarding.');
    const cleanup = await prepared.startMetroForward(8085);
    expect(hints.forward).toHaveBeenCalledWith(8085);
    const values = { metroHost: 'localhost', metroPort: '8085' };
    const input = {
      target: app,
      appBundleId: app,
      positionals: [app],
      surface: 'app' as const,
      hasExistingSession: true,
      relaunch: false,
      prewarmRunnerBeforeOpen: false,
      enableTestIme: false,
      stateDir: '/state',
      execution: {},
      runtimeHints: { values, apply: operations.applyRuntimeHints! },
    };
    await operations.openApplication!(input);
    expect(android.bindRuntimeHints).toHaveBeenCalledWith(
      device,
      android.createLeaseInteractor.mock.calls[0]![1],
    );
    expect(hints.prepare).toHaveBeenCalledWith(input);
    expect(hints.prepare).toHaveBeenCalledBefore(hints.applyRuntimeHints);
    expect(hints.applyRuntimeHints).toHaveBeenCalledWith({ appId: app, values });
    expect(open).toHaveBeenCalledOnce();
    await operations.clearRuntimeHints!({ appId: app, values });
    expect(hints.clearRuntimeHints).toHaveBeenCalledOnce();
    const adb: AndroidAdbProvider = android.bindRuntimeHints.mock.calls[0]![1];
    // A refused server override is a lease ADB error, but the lease is still live.
    release.mockImplementationOnce(async () => {
      await adb.exec(['reverse', '--list'], { serverPort: 5037 });
    });
    await expect(cleanup()).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    const transient = new Error('Could not inspect reverse mappings.');
    release.mockRejectedValueOnce(transient);
    await expect(cleanup()).rejects.toBe(transient);
    await cleanup();
    expect(release).toHaveBeenCalledTimes(3);

    const inspect = async () => {
      await adb.exec(['reverse', '--list']);
    };
    hints.forward.mockResolvedValueOnce(inspect);
    const cleanupAfterLoss = await prepared.startMetroForward(8081);
    closed.abort();
    await vi.waitFor(() => expect(android.closeAdbRoute).toHaveBeenCalledOnce());
    await expect(inspect()).rejects.toMatchObject({
      details: { reason: LEASE_REASONS.connectionClosed.reason },
    });
    await expect(cleanupAfterLoss()).resolves.toBeUndefined();
  } finally {
    await runtime.leaseLifecycle.release!(lease);
  }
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
    const setSetting = vi.fn().mockResolvedValue(undefined);
    const android = {
      createLeaseInteractor: vi.fn().mockReturnValue({ readSetting, setSetting }),
      createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
      closeAdbRoute: vi.fn(async () => {}),
      getForegroundApp: vi.fn().mockResolvedValue({ appId: 'com.example.foreground' }),
      bindRuntimeHints: vi.fn().mockReturnValue({}),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
      bindAppLogs: vi.fn(),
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
      expect(settings.facts.operations.openApplication.available).toBe(true);
      await settings.operations.readSetting?.({ setting: 'text-size' });
      expect(readSetting).toHaveBeenCalledWith('text-size');
      expect(settings.facts.operations.setSetting).toMatchObject({
        available: true,
        subjects: {
          location: { available: true },
          appearance: { available: true },
          locale: { available: true },
          permission: { available: true },
          'location-coordinates': { available: false, reason: 'unsupported-device-kind' },
          'permission-other-app': { available: false, reason: 'unsupported-provider-mode' },
        },
        unlisted: { available: false, reason: 'unsupported-provider-mode' },
      });
      await settings.operations.setSetting?.({ setting: 'appearance', state: 'dark' });
      expect(setSetting).toHaveBeenCalledWith('appearance', 'dark', undefined, undefined);
      // The interactor that wrote the setting is the one built on this lease's ADB connection.
      const [interactorDevice, interactorAdb] = android.createLeaseInteractor.mock.calls[0]!;
      expect(interactorDevice).toBe(device);
      expect(interactorAdb.exec).toBe(exec);

      const reading = owner.inspectFacts(device, ['readClipboard']);
      const writing = owner.inspectFacts(device, ['writeClipboard']);
      const concurrent = owner.inspectFacts(device, ['writeClipboard']);
      const pending = await inspectAndRunAppState();
      expect(pending?.package).toBe('com.example.foreground');
      expect(exec).toHaveBeenCalledTimes(1);

      failProbe(new Error('device offline'));
      const [unknown, first, joined] = await Promise.all([reading, writing, concurrent]);
      expect(first.operations.writeClipboard.available).toBe(false);
      expect(joined.operations.writeClipboard).toEqual(first.operations.writeClipboard);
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
      const cached = await owner.inspectFacts(device, ['writeClipboard']);
      expect(cached.operations.writeClipboard).toEqual(facts.operations.writeClipboard);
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
  const createLeaseInteractor = vi.fn().mockReturnValue({ setSetting: vi.fn(), type: vi.fn() });
  const { runtime, platformModule } = createRegistration(
    config,
    {},
    {
      createLeaseInteractor,
      createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
      closeAdbRoute: vi.fn(async () => {}),
      bindAppLogs: vi.fn(),
      getForegroundApp: vi.fn(),
      bindDeployment: vi.fn(),
      bindRuntimeHints: vi.fn().mockReturnValue({}),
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
    await settings.operations.setSetting?.({ setting: 'locale', state: 'fr-FR' });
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
      createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
      closeAdbRoute: vi.fn(async () => {}),
      getForegroundApp: vi.fn(),
      bindRuntimeHints: vi.fn().mockReturnValue({}),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
      bindAppLogs: vi.fn(),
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

it('reserves one broker device and keeps its identity after tunnel loss until release', async () => {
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
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  };
  const { runtime, platformModule } = createRegistration(config, {}, host);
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
  const request = { leaseProvider: 'adc', leaseId: lease.leaseId };
  const device = (await runtime.deviceInventoryProvider(request))?.[0];
  if (!device) throw new Error('Expected the leased device.');
  closed.abort();
  expect(runtime.ownsDevice(device)).toBe(true);
  expect(await runtime.deviceInventoryProvider(request)).toEqual([]);
  const owner = await platformModule.loadRuntime({} as PlatformRuntimeHost);
  expect(owner.ownsDevice(device)).toBe(true);
  expect(runtime.ownsDevice({ ...device, target: 'tv' })).toBe(false);
  expect(runtime.ownsDevice({ ...device, platform: 'apple' })).toBe(false);
  const facts = await owner.inspectFacts(device, ['appLogDoctor', 'writeClipboard']);
  expect(
    Object.entries(facts.operations)
      .filter(([, fact]) => fact.available)
      .map(([name]) => name)
      .sort(),
  ).toEqual([
    'clearRuntimeHints',
    'closeApplication',
    'finalizeApplicationClose',
    'shutdownTarget',
  ]);
  expect(facts.operations.appLogDoctor).toMatchObject({
    reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason,
  });
  const scope = {
    signal: new AbortController().signal,
    diagnostics: { emit: vi.fn() },
    progress: { report: vi.fn() },
  };
  await expect(
    owner.bind({
      device,
      intent: {
        kind: 'exact-owner',
        owner: owner.owner,
        fence: { token: 'fixture', generation: 1 },
      },
      scope,
    }),
  ).rejects.toMatchObject({
    code: 'DEVICE_NOT_FOUND',
    details: { reason: LEASE_REASONS.connectionClosed.reason },
  });
  const cleanup = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
  expect(Object.keys(cleanup.operations).sort()).toEqual([
    'clearRuntimeHints',
    'closeApplication',
    'finalizeApplicationClose',
    'shutdownTarget',
  ]);
  const closeInput = {
    positionals: ['com.example.fixture'],
    appBundleId: 'com.example.fixture',
    surface: 'app',
    execution: {},
  } as const;
  const teardown = { ...closeInput, endingSession: true } as const;
  for (const input of [
    closeInput,
    { ...closeInput, mode: 'kill' as const },
    { ...teardown, mode: 'kill' as const },
    { ...teardown, ensureReady: true },
    { ...teardown, positionals: ['com.example.other'] },
  ]) {
    await expect(cleanup.operations.closeApplication?.(input)).rejects.toMatchObject({
      code: 'DEVICE_NOT_FOUND',
      details: { reason: LEASE_REASONS.connectionClosed.reason },
    });
  }
  await cleanup.operations.closeApplication?.(teardown);
  await cleanup.operations.finalizeApplicationClose?.({
    appBundleId: 'com.example.fixture',
    surface: 'app',
    retainRunner: false,
    stateDir: '/test',
  });
  const releaseTarget = vi.fn(async (_leaseId: string) => ({
    success: true,
    exitCode: 0,
    stdout: '',
    stderr: '',
  }));
  await cleanup.operations.shutdownTarget?.({ releaseLease: releaseTarget });
  expect(releaseTarget).toHaveBeenCalledExactlyOnceWith(lease.leaseId);
  await cleanup[Symbol.asyncDispose]();
  expect(host.bindDeployment).not.toHaveBeenCalled();
  expect(host.bindAppLogs).not.toHaveBeenCalled();
  expect(() => runtime.getInteractor(device)).toThrow(
    expect.objectContaining({ code: 'DEVICE_NOT_FOUND' }),
  );
  expect(host.createLeaseInteractor).not.toHaveBeenCalled();
  await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
    details: { reason: LEASE_REASONS.instanceEnded.reason },
  });
  expect(connectAdb).toHaveBeenCalledOnce();
  await expect(runtime.leaseLifecycle.heartbeat!(lease)).rejects.toMatchObject({
    details: { reason: LEASE_REASONS.instanceEnded.reason },
  });
  expect(runtime.ownsDevice(device)).toBe(true);
  await runtime.leaseLifecycle.release!(lease);
  expect(runtime.ownsDevice(device)).toBe(false);
  expect(close).toHaveBeenCalledOnce();
});

it('keeps an ambiguous create pending and recovers its confirmed ADC booking after restart', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const id = 'a0000000-0000-4000-8000-000000000001';
  const config = credentials({ ADC_API_KEY: 'workspace', ADC_API_URL: 'https://adc.test' });
  const host = {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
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
      createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
      closeAdbRoute: vi.fn(async () => {}),
      getForegroundApp: vi.fn(),
      bindRuntimeHints: vi.fn().mockReturnValue({}),
      bindDeployment: vi.fn(),
      bindPerformance: vi.fn(),
      bindAppLogs: vi.fn(),
    };
    const { runtime } = createRegistration(config, {}, host);
    await expect(runtime.leaseLifecycle.allocate!(lease)).rejects.toMatchObject({
      details: { httpStatus: status },
    });
    await expect(runtime.leaseLifecycle.release!(lease)).resolves.toEqual({ release: 'confirmed' });
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('binds every perf operation to the lease ADB', async () => {
  const exec = vi.fn();
  const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec });
  vi.mocked(connectAdb).mockResolvedValueOnce({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: new AbortController().signal,
    close: async () => {},
  });
  const perf = Object.fromEntries(
    PERF_OPERATIONS.map((name) => [name, vi.fn().mockResolvedValue({ name })]),
  );
  const android = {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn().mockResolvedValue(perf),
    bindAppLogs: vi.fn(),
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
    for (const name of PERF_OPERATIONS) {
      expect(facts.operations[name]).toEqual({ available: true });
    }
    const scope = {
      signal: new AbortController().signal,
      diagnostics: { emit: vi.fn() },
      progress: { report: vi.fn() },
    };
    const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
    expect(android.bindPerformance).not.toHaveBeenCalled();
    for (const name of PERF_OPERATIONS) {
      const input = { input: name };
      const operation = binding.operations[name] as (value: unknown) => Promise<unknown>;
      await expect(operation(input)).resolves.toEqual({ name });
      expect(perf[name]).toHaveBeenCalledWith(input);
    }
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

const APP_LOG_OPERATIONS = [
  'appLogInspect',
  'appLogDoctor',
  'appLogStart',
  'appLogReattach',
  'appLogCleanup',
] as const;

it('binds app logs to the lease ADB and keeps screen recording refused', async () => {
  const exec = vi.fn();
  const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec });
  vi.mocked(connectAdb).mockResolvedValueOnce({
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: new AbortController().signal,
    close: async () => {},
  });
  const appLogs = Object.fromEntries(
    APP_LOG_OPERATIONS.map((name) => [name, vi.fn().mockResolvedValue({ name })]),
  );
  const android = {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn().mockResolvedValue(appLogs),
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
    const host = {} as PlatformRuntimeHost;
    const owner = await platformModule.loadRuntime(host);
    const facts = await owner.inspectFacts(device, ['appLogStart']);
    for (const name of APP_LOG_OPERATIONS) {
      expect(facts.operations[name]).toEqual({ available: true });
    }
    expect(facts.operations.screenRecordingStart).toEqual({
      available: false,
      reason: 'unsupported-provider-mode',
    });
    const scope = {
      signal: new AbortController().signal,
      diagnostics: { emit: vi.fn() },
      progress: { report: vi.fn() },
    };
    const intent = { kind: 'ordinary' } as const;
    const binding = await owner.bind({ device, intent, scope });
    expect(android.bindAppLogs).not.toHaveBeenCalled();
    expect(binding.operations.screenRecordingStart).toBeUndefined();
    for (const name of APP_LOG_OPERATIONS) {
      const input = { input: name };
      const operation = binding.operations[name] as (value: unknown) => Promise<unknown>;
      await expect(operation(input)).resolves.toEqual({ name });
      expect(appLogs[name]).toHaveBeenCalledWith(...(name === 'appLogInspect' ? [] : [input]));
    }
    expect(android.bindAppLogs).toHaveBeenCalledOnce();
    const [adb, boundHost, boundOwner, request] = android.bindAppLogs.mock.calls[0]!;
    expect(adb.exec).toBe(exec);
    expect(boundHost).toBe(host);
    expect(boundOwner).toBe(owner.owner);
    expect(request).toEqual({ device, intent, scope });
  } finally {
    provider.mockRestore();
    await runtime.leaseLifecycle.release!(lease);
  }
});

it('refuses lease ADB calls with a typed closed-connection reason once the tunnel ends', async () => {
  const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec: vi.fn() });
  const closed = new AbortController();
  const tunnel = {
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    closed: closed.signal,
    close: async () => {},
  };
  vi.mocked(connectAdb)
    .mockResolvedValueOnce(tunnel)
    .mockResolvedValueOnce({ ...tunnel, closed: new AbortController().signal });
  const second = { ...lease, leaseId: 'session-two' };
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const android = {
    createLeaseInteractor: vi.fn().mockReturnValue({ screenshot: vi.fn() }),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  };
  const { runtime, platformModule } = createRegistration(config, {}, android);
  try {
    await runtime.leaseLifecycle.allocate!(lease, { flags: { target: 'mobile' } });
    const request = { leaseProvider: 'adc', leaseId: lease.leaseId };
    const device = (await runtime.deviceInventoryProvider(request))?.[0];
    if (!device) throw new Error('Expected the leased device.');
    const owner = await platformModule.loadRuntime({} as PlatformRuntimeHost);
    const binding = await owner.bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: vi.fn() },
        progress: { report: vi.fn() },
      },
    });
    await expect(binding.operations.ensureReady?.({})).resolves.toBe(device);
    await expect(binding.operations.bootTarget?.({})).resolves.toBe(device);
    const leaseAdb = provider.mock.calls.find((call) => call[3] !== undefined)!;
    const teardownAdb = provider.mock.calls.find((call) => call[3] === undefined)!;
    const socket = leaseAdb[1];
    expect(socket()).toBe('localfilesystem:/test-server');
    closed.abort();
    await vi.waitFor(() => expect(() => socket()).toThrow());
    const ended = expect.objectContaining({
      code: 'DEVICE_NOT_FOUND',
      details: { reason: LEASE_REASONS.connectionClosed.reason },
    });
    expect(() => socket()).toThrow(ended);
    await expect(binding.operations.ensureReady?.({})).rejects.toEqual(ended);
    await expect(binding.operations.bootTarget?.({})).rejects.toEqual(ended);
    await expect(
      binding.operations.captureScreenshot?.({ outPath: 'capture.png' }),
    ).rejects.toEqual(ended);
    // The lease closed its helper route on the way out, through a transport that keeps this
    // tunnel's own socket after the public one stopped answering.
    await vi.waitFor(() =>
      expect(android.closeAdbRoute).toHaveBeenCalledExactlyOnceWith(leaseAdb[3]),
    );
    expect(android.createAdbRoute).toHaveBeenCalledExactlyOnceWith({
      teardown: expect.any(Function),
    });
    expect(teardownAdb[1]()).toBe('localfilesystem:/test-server');

    // The old lease can retire after its serial has already been issued again.
    await expect(runtime.leaseLifecycle.heartbeat!(lease)).rejects.toMatchObject({
      details: { reason: LEASE_REASONS.instanceEnded.reason },
    });
    await runtime.leaseLifecycle.allocate!(second, { flags: { target: 'mobile' } });
    await runtime.leaseLifecycle.release!(lease);
    expect(runtime.ownsDevice(device)).toBe(true);
    expect(await runtime.deviceInventoryProvider({ ...request, leaseId: second.leaseId })).toEqual([
      device,
    ]);
    await expect(binding.operations.ensureReady?.({})).rejects.toEqual(ended);
    expect(() => socket()).toThrow(ended);
  } finally {
    provider.mockRestore();
    await runtime.leaseLifecycle.release!(lease);
    await runtime.leaseLifecycle.release!(second);
  }
});

it('keeps a lease ADB call on its own lease after another lease takes the same serial', async () => {
  const provider = vi.spyOn(adbModule, 'createAdbProvider').mockReturnValue({ exec: vi.fn() });
  const tunnel = (socketSpec: string) => ({
    serial: 'localfilesystem:/reused-device',
    socketSpec,
    closed: new AbortController().signal,
    close: async () => {},
  });
  vi.mocked(connectAdb)
    .mockResolvedValueOnce(tunnel('localfilesystem:/first-server'))
    .mockResolvedValueOnce(tunnel('localfilesystem:/second-server'));
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const android = {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  };
  const second = { ...lease, leaseId: 'session-two' };
  const { runtime } = createRegistration(config, {}, android);
  try {
    await runtime.leaseLifecycle.allocate!(lease, { flags: { target: 'mobile' } });
    const firstSocket = provider.mock.calls.find((call) => call[3] !== undefined)![1];
    await runtime.leaseLifecycle.release!(lease);
    expect(android.closeAdbRoute).toHaveBeenCalledOnce();

    await runtime.leaseLifecycle.allocate!(second, { flags: { target: 'mobile' } });

    // The first lease's retained executor never reaches the lease that reused its serial.
    expect(() => firstSocket()).toThrow(
      expect.objectContaining({ details: { reason: 'lease-connection-closed' } }),
    );
    const secondSocket = provider.mock.calls.filter((call) => call[3] !== undefined)[1]![1];
    expect(secondSocket()).toBe('localfilesystem:/second-server');
  } finally {
    provider.mockRestore();
    await runtime.leaseLifecycle.release!(second);
  }
});

it('refuses a binding kept from an ended lease instead of reaching the lease that reuses its serial', async () => {
  const tunnel = (socketSpec: string) => ({
    serial: 'localfilesystem:/reused-device',
    socketSpec,
    closed: new AbortController().signal,
    close: async () => {},
  });
  vi.mocked(connectAdb)
    .mockResolvedValueOnce(tunnel('localfilesystem:/first-server'))
    .mockResolvedValueOnce(tunnel('localfilesystem:/second-server'));
  const config = credentials({
    ADC_LEASE_TOKEN: 'lease',
    ADC_ADB_WEBSOCKET_URL: url,
    ADC_API_URL: 'https://adc.test',
  });
  const readSetting = vi.fn(async () => ({ setting: 'text-size', value: '1.0' }));
  const android = {
    createLeaseInteractor: vi.fn().mockReturnValue({ readSetting }),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(async () => ({})),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  };
  const second = { ...lease, leaseId: 'session-two' };
  const { runtime, platformModule } = createRegistration(config, {}, android);
  const scope = {
    signal: new AbortController().signal,
    diagnostics: { emit: vi.fn() },
    progress: { report: vi.fn() },
  };
  try {
    await runtime.leaseLifecycle.allocate!(lease, { flags: { target: 'mobile' } });
    const [device] =
      (await runtime.deviceInventoryProvider({ leaseProvider: 'adc', leaseId: lease.leaseId })) ??
      [];
    if (!device) throw new Error('Expected the leased device.');
    const owner = await platformModule.loadRuntime({} as PlatformRuntimeHost);
    const retained = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });
    await runtime.leaseLifecycle.release!(lease);
    await runtime.leaseLifecycle.allocate!(second, { flags: { target: 'mobile' } });

    await expect(retained.operations.readSetting?.({ setting: 'text-size' })).rejects.toMatchObject(
      {
        code: 'DEVICE_NOT_FOUND',
        details: { reason: 'lease-connection-closed' },
      },
    );
    expect(readSetting).not.toHaveBeenCalled();
  } finally {
    await runtime.leaseLifecycle.release!(second);
  }
});
