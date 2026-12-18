import type {
  AppLogBackgroundProcess,
  AppLogOutputSink,
  AppLogRuntimeHost,
} from '@agent-device/contracts/app-log-runtime';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { describe, expect, test, vi } from 'vitest';
import { androidAppLogDescriptorCodec, createAndroidAppLogEnvelope } from './descriptor.ts';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createAndroidAppLogRuntime, createLeaseAndroidAppLogRuntime } from './runtime.ts';
import { ApksimProcesses } from '../apksim/lifecycle.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import '../__tests__/test-utils/android-host-test-setup.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};

const scope: PlatformRequestScope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => {} },
  progress: { report: () => {} },
};

describe('Android app-log runtime', () => {
  test('decodes only marker-backed local and transport-composed descriptors', () => {
    for (const transport of [
      'android-logcat-local',
      'android-logcat-transport-composed',
      'android-apksim-control',
    ] as const) {
      expect(
        androidAppLogDescriptorCodec.decode({
          transport,
          outputPath: '/tmp/app.log',
          pidPath: '/tmp/app-log.pid',
        }),
      ).toMatchObject({ status: 'decoded', descriptor: { transport } });
    }
    expect(
      androidAppLogDescriptorCodec.decode({
        transport: 'android-logcat-transport-composed',
        outputPath: '/tmp/app.log',
      }),
    ).toMatchObject({ status: 'invalid' });
    expect(
      androidAppLogDescriptorCodec.decode({
        transport: 'android-logcat',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/app-log.pid',
      }),
    ).toMatchObject({ status: 'invalid' });
  });

  test('binds complete local facts and preserves logcat recovery command parity', async () => {
    const fixture = hostFixture();
    const owner = createAndroidAppLogRuntime(fixture.host, new ApksimProcesses());
    const binding = await owner.bind({ device, intent: { kind: 'ordinary' }, scope });

    expect(binding.facts.operations.appLogStart).toEqual({ available: true });
    const started = await binding.operations.appLogStart?.({
      sessionId: 'session-1',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: '/tmp/app.log',
      pidPath: '/tmp/app-log.pid',
      fence: { token: 'fence', generation: 1 },
    });
    expect(started?.envelope.descriptor.body).toEqual({
      transport: 'android-logcat-local',
      outputPath: '/tmp/app.log',
      pidPath: '/tmp/app-log.pid',
      lifetimeId: 'lifetime-1',
    });
    expect(fixture.commands).toEqual([
      ['adb', '-s', 'emulator-5554', 'shell', 'pidof', 'com.example.app'],
    ]);
    expect(fixture.backgroundCommands).toEqual([
      ['adb', '-s', 'emulator-5554', 'logcat', '-v', 'time', '--pid', '123'],
    ]);

    const handle = started?.pendingHandle.transfer();
    expect(handle?.inspect()).toMatchObject({ backend: 'android', state: 'active' });
    expect(await handle?.finish()).toMatchObject({
      status: 'completed',
      result: { backend: 'android', outputPath: '/tmp/app.log' },
    });
    expect(fixture.terminated()).toBe(true);
    expect(fixture.outputDisposed()).toBe(true);
  });

  test('keeps unsafe package names out of adb arguments', async () => {
    const fixture = hostFixture();
    const binding = await createAndroidAppLogRuntime(fixture.host, new ApksimProcesses()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope,
    });
    await expect(
      binding.operations.appLogStart?.({
        sessionId: 'session-1',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example; reboot',
        outputPath: '/tmp/app.log',
        fence: { token: 'fence', generation: 1 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(fixture.commands).toEqual([]);
  });

  test('preserves the exact request cancellation reason during doctor probes', async () => {
    const controller = new AbortController();
    const reason = new Error('request cancelled');
    const fixture = hostFixture({
      commandRun: async () => {
        controller.abort(reason);
        throw reason;
      },
    });
    const binding = await createAndroidAppLogRuntime(fixture.host, new ApksimProcesses()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope: { ...scope, signal: controller.signal },
    });
    await expect(
      binding.operations.appLogDoctor?.({ appBundleId: 'com.example.app' }),
    ).rejects.toBe(reason);
  });

  test('rejects cross-session start and recovery paths before host authority is used', async () => {
    const fixture = hostFixture();
    const runtimeOwner = createAndroidAppLogRuntime(fixture.host, new ApksimProcesses());
    const binding = await runtimeOwner.bind({ device, intent: { kind: 'ordinary' }, scope });
    const envelope = createAndroidAppLogEnvelope({
      sessionId: 'session-1',
      device,
      owner: runtimeOwner.owner,
      fence: { token: 'fence', generation: 1 },
      descriptor: {
        transport: 'android-logcat-local',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/other/app-log.pid',
      },
    });

    await expect(binding.operations.appLogReattach?.({ envelope })).resolves.toMatchObject({
      status: 'unreattachable',
      reason: 'descriptor-invalid',
    });
    await expect(binding.operations.appLogCleanup?.({ envelope })).resolves.toMatchObject({
      status: 'cleanup-pending',
      reason: 'ownership-fence-lost',
    });
    await expect(
      binding.operations.appLogStart?.({
        sessionId: 'session-1',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/other/app.log',
        fence: { token: 'fence', generation: 1 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(fixture.markerReads()).toBe(0);
    expect(fixture.outputOpens()).toBe(0);
  });

  test('classifies a captured narrow provider transport while preserving marker authority', async () => {
    const fixture = hostFixture({ processTransportMode: 'transport-composed' });
    const binding = await createAndroidAppLogRuntime(fixture.host, new ApksimProcesses()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope,
    });

    expect(binding.facts.device.providerMode).toBe('transport-composed');
    expect(binding.facts.operations.appLogStart).toEqual({ available: true });
    const started = await binding.operations.appLogStart?.({
      sessionId: 'session-1',
      lifetimeId: 'lifetime-1',
      appBundleId: 'com.example.app',
      outputPath: '/tmp/app.log',
      pidPath: '/tmp/app-log.pid',
      fence: { token: 'fence', generation: 1 },
    });
    expect(started?.envelope.descriptor.body).toEqual({
      transport: 'android-logcat-transport-composed',
      outputPath: '/tmp/app.log',
      pidPath: '/tmp/app-log.pid',
      lifetimeId: 'lifetime-1',
    });
    expect(fixture.markerPaths).toEqual(['/tmp/app-log.pid']);
    await started?.pendingHandle.transfer().finish();
  });

  test('a lease runtime reads the PID and runs the doctor over the lease ADB only', async () => {
    let hostCommands = 0;
    const fixture = hostFixture({
      processTransportMode: 'transport-composed',
      commandRun: async () => {
        hostCommands += 1;
        throw new Error('Host ADB must not run');
      },
    });
    const leaseCalls: string[] = [];
    const lease = {
      exec: async (args: readonly string[]) => {
        leaseCalls.push(args.join(' '));
        const stdout = args.includes('pidof')
          ? '123\n'
          : args.includes('date')
            ? '1734450000.250000000\n'
            : 'ok\n';
        return { stdout, stderr: '', exitCode: 0 };
      },
    };
    const owner = providerRuntimeOwner('adc', 'default');
    const leased = { ...device, id: 'localfilesystem:/lease', kind: 'device' as const };
    const started = await withAndroidAdbProvider(lease, { serial: leased.id }, async () => {
      const binding = await createLeaseAndroidAppLogRuntime(fixture.host, owner).bind({
        device: leased,
        intent: { kind: 'exact-owner', owner, fence: { token: 'fence', generation: 1 } },
        scope,
      });
      await expect(
        binding.operations.appLogDoctor?.({ appBundleId: 'com.example.app' }),
      ).resolves.toMatchObject({ checks: { adbAvailable: true, androidPidVisible: true } });
      return await binding.operations.appLogStart?.({
        sessionId: 'session-1',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/app-log.pid',
        fence: { token: 'fence', generation: 1 },
      });
    });

    expect(started?.envelope.owner).toEqual(owner);
    expect(started?.envelope.descriptor.body).toMatchObject({
      transport: 'android-logcat-transport-composed',
    });
    expect(leaseCalls).toEqual([
      'shell echo ok',
      'shell pidof com.example.app',
      'shell date +%s.%N',
      'shell pidof com.example.app',
    ]);
    expect(hostCommands).toBe(0);
    expect(fixture.backgroundCommands).toEqual([
      [
        'adb',
        '-s',
        leased.id,
        'logcat',
        '-v',
        'time',
        '-T',
        '1734450000.250000000',
        '--pid',
        '123',
      ],
    ]);
    await started?.pendingHandle.transfer().finish();
  });

  const leased = { ...device, id: 'localfilesystem:/lease', kind: 'device' as const };
  const leaseOwner = providerRuntimeOwner('adc', 'default');
  const leaseStartInput = {
    sessionId: 'session-1',
    lifetimeId: 'lifetime-1',
    appBundleId: 'com.example.app',
    outputPath: '/tmp/app.log',
    pidPath: '/tmp/app-log.pid',
    fence: { token: 'fence', generation: 1 },
  };
  // The provider's typed refusal for a call on a lease whose connection closed.
  const closedLease = () =>
    Object.assign(new Error('The lease is closed.'), {
      code: 'DEVICE_NOT_FOUND',
      details: { reason: 'lease-connection-closed' },
    });
  type LeaseAnswer = { stdout: string; stderr: string; exitCode: number };
  const answer = (stdout: string): LeaseAnswer => ({ stdout, stderr: '', exitCode: 0 });

  async function startLeaseLogs(
    fixture: ReturnType<typeof hostFixture>,
    exec: (args: readonly string[], options?: { signal?: AbortSignal }) => Promise<LeaseAnswer>,
  ) {
    return await withAndroidAdbProvider({ exec }, { serial: leased.id }, async () => {
      const binding = await createLeaseAndroidAppLogRuntime(fixture.host, leaseOwner).bind({
        device: leased,
        intent: { kind: 'ordinary' },
        scope,
      });
      return await binding.operations.appLogStart?.(leaseStartInput);
    });
  }

  test.each([
    { name: 'its clock is closed', failing: 'date', reason: 'owner-unavailable' },
    { name: 'its process lookup is closed', failing: 'pidof', reason: 'owner-unavailable' },
    { name: 'its clock has no sub-second digits', failing: 'whole', reason: undefined },
  ])('a lease runtime refuses to start when $name', async (row) => {
    const fixture = hostFixture({ processTransportMode: 'transport-composed' });
    const start = startLeaseLogs(fixture, async (args) => {
      if (args.includes(row.failing)) throw closedLease();
      if (args.includes('date'))
        return answer(row.failing === 'whole' ? '1734450000\n' : '1734450000.250\n');
      return answer('123\n');
    });

    await expect(start).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      ...(row.reason ? { details: { reason: row.reason } } : {}),
    });
    expect(fixture.backgroundCommands).toEqual([]);
  });

  test('a lease stream retries an unanswered lookup and fails once the lease is closed', async () => {
    const fixture = hostFixture({ processTransportMode: 'transport-composed' });
    // Polls run back to back, so the monitor reaches each answer without real waits.
    (fixture.host as { clock: AppLogRuntimeHost['clock'] }).clock = {
      now: () => 100,
      sleep: async () => await new Promise<void>((resolve) => setTimeout(resolve, 0)),
    };
    const lookups: LeaseAnswer[] = [
      answer('123\n'),
      { stdout: '', stderr: 'pidof: unexpected output', exitCode: 255 },
    ];
    const lookupSignals: (AbortSignal | undefined)[] = [];
    const started = await startLeaseLogs(fixture, async (args, options) => {
      if (args.includes('date')) return answer('1734450000.250\n');
      lookupSignals.push(options?.signal);
      const next = lookups.shift();
      if (!next) throw closedLease();
      return next;
    });
    const handle = started?.pendingHandle.transfer();

    await vi.waitFor(() => expect(handle?.inspect().state).toBe('failed'));
    expect(handle?.inspect().failure).toMatchObject({
      code: 'COMMAND_FAILED',
      reason: 'owner-unavailable',
    });
    expect(lookups).toEqual([]);
    // Every lookup carries a signal, so a stop or an exited child cancels it.
    expect(lookupSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(fixture.terminated()).toBe(true);
    await vi.waitFor(() => expect(fixture.outputDisposed()).toBe(true));
  });

  test('a lease stream keeps polling through adb refusals and an untyped device error', async () => {
    const fixture = hostFixture({ processTransportMode: 'transport-composed' });
    (fixture.host as { clock: AppLogRuntimeHost['clock'] }).clock = {
      now: () => 100,
      sleep: async () => await new Promise<void>((resolve) => setTimeout(resolve, 0)),
    };
    const refusal = (stderr: string): LeaseAnswer => ({ stdout: '', stderr, exitCode: 1 });
    const lookups: Array<LeaseAnswer | Error> = [
      answer('123\n'),
      refusal('adb: device unauthorized'),
      refusal('adb: no devices/emulators found'),
      Object.assign(new Error('device busy'), { code: 'DEVICE_NOT_FOUND' }),
    ];
    let recovered = 0;
    const started = await startLeaseLogs(fixture, async (args) => {
      if (args.includes('date')) return answer('1734450000.250\n');
      const next = lookups.shift();
      if (next instanceof Error) throw next;
      if (next) return next;
      recovered += 1;
      return answer('123\n');
    });
    const handle = started?.pendingHandle.transfer();

    await vi.waitFor(() => expect(recovered).toBeGreaterThan(0));
    expect(handle?.inspect()).toMatchObject({ state: 'active' });
    expect(handle?.inspect().failure).toBeUndefined();
    expect(fixture.terminated()).toBe(false);
    await handle?.finish();
  });

  test('a lease runtime reattaches and cleans up from the local marker, without any ADB', async () => {
    let hostCommands = 0;
    const fixture = hostFixture({
      processTransportMode: 'transport-composed',
      commandRun: async () => {
        hostCommands += 1;
        throw new Error('Host ADB must not run');
      },
    });
    const owner = providerRuntimeOwner('adc', 'default');
    const leased = { ...device, id: 'localfilesystem:/lease', kind: 'device' as const };
    // Recovery runs in a later request, after the lease connection may be gone.
    const binding = await createLeaseAndroidAppLogRuntime(fixture.host, owner).bind({
      device: leased,
      intent: { kind: 'exact-owner', owner, fence: { token: 'fence', generation: 1 } },
      scope,
    });
    const envelope = createAndroidAppLogEnvelope({
      sessionId: 'session-1',
      device: leased,
      owner,
      fence: { token: 'fence', generation: 1 },
      descriptor: {
        transport: 'android-logcat-transport-composed',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/app-log.pid',
        lifetimeId: 'lifetime-1',
      },
    });

    await expect(binding.operations.appLogReattach?.({ envelope })).resolves.toMatchObject({
      status: 'missing',
    });
    await expect(binding.operations.appLogCleanup?.({ envelope })).resolves.toMatchObject({
      status: 'already-missing',
    });
    expect(fixture.markerReads()).toBe(2);
    expect(hostCommands).toBe(0);
  });

  test('a lease runtime refuses outside the lease ADB scope', async () => {
    const fixture = hostFixture({ processTransportMode: 'transport-composed' });
    const owner = providerRuntimeOwner('adc', 'default');
    const binding = await createLeaseAndroidAppLogRuntime(fixture.host, owner).bind({
      device,
      intent: { kind: 'ordinary' },
      scope,
    });
    await expect(
      binding.operations.appLogStart?.({
        sessionId: 'session-1',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/app-log.pid',
        fence: { token: 'fence', generation: 1 },
      }),
    ).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' });
    expect(fixture.commands).toEqual([]);
  });

  test('fails closed when a narrow provider transport cannot spawn logcat', async () => {
    const fixture = hostFixture({
      processTransportMode: 'transport-composed',
      processStartAvailable: false,
    });
    const binding = await createAndroidAppLogRuntime(fixture.host, new ApksimProcesses()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope,
    });

    expect(binding.facts.operations.appLogStart).toMatchObject({
      available: false,
      reason: 'owner-capability-missing',
    });
    expect(binding.operations.appLogStart).toBeUndefined();
  });

  test('rejects before envelope adoption when initial managed process publication fails', async () => {
    const failure = new Error('marker publication failed');
    const fixture = hostFixture({ processStartError: failure });
    const binding = await createAndroidAppLogRuntime(fixture.host, new ApksimProcesses()).bind({
      device,
      intent: { kind: 'ordinary' },
      scope,
    });

    await expect(
      binding.operations.appLogStart?.({
        sessionId: 'session-1',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/app.log',
        pidPath: '/tmp/app-log.pid',
        fence: { token: 'fence', generation: 1 },
      }),
    ).rejects.toBe(failure);
    expect(fixture.outputDisposed()).toBe(true);
  });
});

function hostFixture(
  options: {
    commandRun?: AppLogRuntimeHost['commands']['run'];
    processTransportMode?: 'local' | 'transport-composed';
    processStartAvailable?: boolean;
    processStartError?: Error;
  } = {},
) {
  const commands: (readonly string[])[] = [];
  const backgroundCommands: (readonly string[])[] = [];
  let terminated = false;
  let outputDisposed = false;
  let outputOpens = 0;
  let markerReads = 0;
  const markerPaths: Array<string | undefined> = [];
  let resolveWait:
    | ((result: { stdout: string; stderr: string; exitCode: number }) => void)
    | undefined;
  const wait = new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
    resolveWait = resolve;
  });
  const output: AppLogOutputSink = {
    write: async () => {},
    [Symbol.asyncDispose]: async () => {
      outputDisposed = true;
    },
  };
  const process: AppLogBackgroundProcess = {
    marker: { pid: 42, startTime: 'started', command: 'adb logcat --pid 123' },
    wait,
    terminate: async () => {
      terminated = true;
      resolveWait?.({ stdout: '', stderr: '', exitCode: 0 });
    },
    [Symbol.asyncDispose]: async () => {},
  };
  const startProcess: AppLogRuntimeHost['processes']['start'] = async ({ command, markerPath }) => {
    if (command.kind !== 'android-adb') throw new Error('Expected a typed Android adb command');
    backgroundCommands.push(['adb', '-s', command.serial, ...command.args]);
    markerPaths.push(markerPath);
    if (options.processStartError) throw options.processStartError;
    return process;
  };
  const host: AppLogRuntimeHost = {
    appleTools: {
      isXcrunAvailable: async () => false,
      run: async () => {
        throw new Error('unused');
      },
    },
    toolchains: { prepare: async () => undefined },
    artifacts: {
      resolveSession: () => ({ outputPath: '/tmp/app.log', pidPath: '/tmp/app-log.pid' }),
    },
    commands: {
      which: async () => 'adb',
      run: async (request, signal) => {
        if (options.commandRun) return await options.commandRun(request, signal);
        const { executable, args } = request;
        commands.push([executable, ...args]);
        return { stdout: '123\n', stderr: '', exitCode: 0 };
      },
    },
    outputs: {
      openAppend: async () => {
        outputOpens += 1;
        return output;
      },
      readTail: async () => '',
    },
    processTransports: {
      resolve: async () => ({
        mode: options.processTransportMode ?? 'local',
        ...(options.processStartAvailable === false ? {} : { start: startProcess }),
      }),
    },
    processes: {
      start: startProcess,
      readMarker: async () => {
        markerReads += 1;
        return { status: 'missing' };
      },
      clearMarker: async () => {},
      inspect: async () => 'missing',
      terminate: async () => 'already-missing',
    },
    clock: { now: () => 100, sleep: waitForMonitorWake },
  };
  return {
    host,
    commands,
    backgroundCommands,
    terminated: () => terminated,
    outputDisposed: () => outputDisposed,
    outputOpens: () => outputOpens,
    markerReads: () => markerReads,
    markerPaths,
  };
}

async function waitForMonitorWake(_milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}
