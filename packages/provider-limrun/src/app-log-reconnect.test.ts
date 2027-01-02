import { expect, test, vi } from 'vitest';

const iosClient = vi.hoisted(() => ({
  appLogTail: vi.fn(async () => 'provider line\n'),
  disconnect: vi.fn(),
}));
type FakeAndroidTunnel = {
  address: { address: string; port: number };
  close: () => void;
};

const androidClient = vi.hoisted(() => ({
  disconnect: vi.fn(),
}));
/** The reader raises its ADB tunnel itself and publishes it through the host adb. */
const adbTunnel = vi.hoisted(() => ({
  start: vi.fn(async (): Promise<FakeAndroidTunnel> => {
    throw new Error('tunnel failed');
  }),
}));
vi.mock('@limrun/api/tunnel', () => ({ startTcpTunnel: adbTunnel.start }));

vi.mock('@limrun/api/ios-client', () => ({
  createInstanceClient: vi.fn(async () => iosClient),
}));
vi.mock('@limrun/api/instance-client', () => ({
  createInstanceClient: vi.fn(async () => androidClient),
}));

import {
  androidAdbHostTarget,
  androidAdbInvocation,
  androidAdbSerialTarget,
  serializeAndroidAdbInvocation,
  type AndroidAdbInvocation,
} from '@agent-device/platform-android/mechanics';
import { reconnectLimrunAppLogReader } from './app-log-reconnect.ts';
import { attachedLimrunInstanceId } from './device.ts';
import { createInstanceClient as createAndroidInstanceClient } from '@limrun/api/instance-client';
import { createInstanceClient as createIosInstanceClient } from '@limrun/api/ios-client';
import type {
  LimrunAdbCommandOptions,
  LimrunAdbExecutor,
  LimrunRuntimeDependencies,
} from './runtime-dependencies.ts';

const iosDependencies = {
  ios: {
    createAppLogReader: ({
      client,
    }: Parameters<LimrunRuntimeDependencies['ios']['createAppLogReader']>[0]) => ({
      readLogs: async (app: string, limit: number) => client.appLogTail(app, limit),
      [Symbol.asyncDispose]: async () => {},
    }),
  },
} as unknown as LimrunRuntimeDependencies;

test('reattaches an owned Limrun instance without persisting credentials', async () => {
  const get = vi.fn(async () => ({
    metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
    status: { state: 'ready', apiUrl: 'https://instance', token: 'secret' },
  }));
  const signal = new AbortController().signal;
  const outcome = await reconnectLimrunAppLogReader({
    limrun: {
      iosInstances: {
        get,
      },
    } as never,
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'ios',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/one/app.log',
    },
    dependencies: iosDependencies,
    signal,
  });
  expect(get).toHaveBeenCalledWith('instance-a', { timeout: 5_000, maxRetries: 0, signal });
  expect(outcome.status).toBe('opened');
  if (outcome.status !== 'opened') return;
  expect(await outcome.reader.readLogs('com.example.app', 20, new AbortController().signal)).toBe(
    'provider line\n',
  );
  await outcome.reader[Symbol.asyncDispose]();
  expect(iosClient.disconnect).toHaveBeenCalledOnce();
});

test('fails closed when the instance labels do not match the descriptor lease', async () => {
  const outcome = await reconnectLimrunAppLogReader({
    limrun: {
      iosInstances: {
        get: vi.fn(async () => ({
          metadata: { labels: { provider: 'limrun', leaseId: 'another-lease' } },
          status: { state: 'ready', apiUrl: 'https://instance', token: 'secret' },
        })),
      },
    } as never,
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'ios',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/one/app.log',
    },
    dependencies: iosDependencies,
  });
  expect(outcome).toEqual({ status: 'ownership-lost' });
});

test('reports an owned instance whose status carries no control token as missing', async () => {
  vi.mocked(createIosInstanceClient).mockClear();
  const outcome = await reconnectLimrunAppLogReader({
    limrun: {
      iosInstances: {
        get: vi.fn(async () => ({
          metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
          status: { state: 'ready', apiUrl: 'https://instance' },
        })),
      },
    } as never,
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'ios',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/one/app.log',
    },
    dependencies: iosDependencies,
  });
  expect(outcome).toEqual({ status: 'missing' });
  expect(createIosInstanceClient).not.toHaveBeenCalled();
});

test('disconnects the Android instance client when tunnel acquisition fails', async () => {
  androidClient.disconnect.mockClear();
  await expect(
    reconnectLimrunAppLogReader({
      limrun: {
        androidInstances: {
          get: vi.fn(async () => ({
            metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
            status: {
              state: 'ready',
              apiUrl: 'https://instance',
              adbWebSocketUrl: 'wss://adb',
              token: 'secret',
            },
          })),
        },
      } as never,
      descriptor: {
        transport: 'limrun-log-poller',
        platform: 'android',
        leaseId: 'lease-a',
        instanceId: 'instance-a',
        ownership: 'created',
        appBundleId: 'com.example.app',
        outputPath: '/sessions/one/app.log',
      },
      dependencies: iosDependencies,
    }),
  ).rejects.toThrow('tunnel failed');
  expect(androidClient.disconnect).toHaveBeenCalledOnce();
});

test('addresses app-log adb traffic at the tunnel serial and hands cleanup a command that selects no device', async () => {
  const calls: Array<{
    selector: AndroidAdbInvocation['target']['selector'];
    command: string[];
    argv: string[];
    options: LimrunAdbCommandOptions | undefined;
  }> = [];
  const closeTunnel = vi.fn();
  adbTunnel.start.mockImplementationOnce(async () => ({
    address: { address: '127.0.0.1', port: 62_001 },
    close: closeTunnel,
  }));
  androidClient.disconnect.mockClear();
  const outcome = await reconnectLimrunAppLogReader({
    limrun: {
      androidInstances: {
        get: vi.fn(async () => ({
          metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
          status: {
            state: 'ready',
            apiUrl: 'https://instance',
            adbWebSocketUrl: 'wss://adb',
            token: 'secret',
          },
        })),
      },
    } as never,
    descriptor: {
      transport: 'limrun-log-poller',
      platform: 'android',
      leaseId: 'lease-a',
      instanceId: 'instance-a',
      ownership: 'created',
      appBundleId: 'com.example.app',
      outputPath: '/sessions/one/app.log',
    },
    dependencies: {
      host: {
        runAdb: async (
          invocation: AndroidAdbInvocation,
          options?: LimrunAdbCommandOptions,
        ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
          calls.push({
            selector: invocation.target.selector,
            command: [...invocation.command],
            argv: [...serializeAndroidAdbInvocation(invocation)],
            options,
          });
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      android: {
        deviceAdbInvocation: (serial: string, command: readonly string[]) =>
          androidAdbInvocation(androidAdbSerialTarget(serial), command),
        hostAdbInvocation: (command: readonly string[]) =>
          androidAdbInvocation(androidAdbHostTarget(), command),
        createAdbRoute: () => ({ androidAdbRoute: true as const }),
        closeAdbRoute: async () => {},
        excludeHostSerial: () => () => {},
        readLogs: async (adb: LimrunAdbExecutor) => {
          await adb(['shell', 'logcat', '-d', '-T', '20']);
          return 'line secret\n';
        },
      },
    } as unknown as LimrunRuntimeDependencies,
  });
  expect(outcome.status).toBe('opened');
  if (outcome.status !== 'opened') return;

  await expect(
    outcome.reader.readLogs('com.example.app', 20, new AbortController().signal),
  ).resolves.toBe('line [REDACTED]\n');
  // The reader published its tunnel through the host adb, a server-level command.
  expect(calls[0]).toEqual({
    selector: { kind: 'unspecified' },
    command: ['connect', '127.0.0.1:62001'],
    argv: ['connect', '127.0.0.1:62001'],
    options: { timeoutMs: 30_000 },
  });
  // The tunnel serial is addressing, so the command the reader wrote travels unchanged: no `-s`
  // is stitched back into the payload the provider hands over.
  expect(calls[1]).toEqual({
    selector: { kind: 'serial', serial: '127.0.0.1:62001' },
    command: ['shell', 'logcat', '-d', '-T', '20'],
    argv: ['-s', '127.0.0.1:62001', 'shell', 'logcat', '-d', '-T', '20'],
    options: undefined,
  });

  await outcome.reader[Symbol.asyncDispose]();
  // Ending the tunnel's adb connection is a server-level command, so it addresses no device and
  // names the serial where adb expects it: in the command.
  expect(calls[2]).toEqual({
    selector: { kind: 'unspecified' },
    command: ['disconnect', '127.0.0.1:62001'],
    argv: ['disconnect', '127.0.0.1:62001'],
    options: { allowFailure: true, timeoutMs: 10_000 },
  });
  expect(closeTunnel).toHaveBeenCalledOnce();
  expect(androidClient.disconnect).toHaveBeenCalledOnce();
});

const ATTACHED_ACCESS = { apiUrl: 'https://attached.example/api', token: 'instance-token' };

function attachedDescriptor(
  instanceId = attachedLimrunInstanceId(ATTACHED_ACCESS.apiUrl),
  ownership: 'created' | 'attached' = 'attached',
) {
  return {
    transport: 'limrun-log-poller',
    platform: 'ios',
    leaseId: 'lease-a',
    instanceId,
    ownership,
    appBundleId: 'com.example.app',
    outputPath: '/sessions/one/app.log',
  } as const;
}

test('reattaches app logs to the attached instance the descriptor names', async () => {
  const outcome = await reconnectLimrunAppLogReader({
    instances: { ios: ATTACHED_ACCESS },
    descriptor: attachedDescriptor(),
    dependencies: iosDependencies,
  });
  expect(vi.mocked(createIosInstanceClient)).toHaveBeenLastCalledWith({
    ...ATTACHED_ACCESS,
    logLevel: 'none',
  });
  expect(outcome.status).toBe('opened');

  const replaced = await reconnectLimrunAppLogReader({
    instances: { ios: { ...ATTACHED_ACCESS, apiUrl: 'https://another-instance.example/api' } },
    descriptor: attachedDescriptor(),
    dependencies: iosDependencies,
  });
  expect(replaced).toEqual({ status: 'ownership-lost' });
});

test('reattaches a created instance through the organization API while another is attached', async () => {
  const get = vi.fn(async () => ({
    metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
    status: { state: 'ready', apiUrl: 'https://created.example/api', token: 'created-token' },
  }));
  const outcome = await reconnectLimrunAppLogReader({
    limrun: { iosInstances: { get } } as never,
    instances: { ios: ATTACHED_ACCESS },
    descriptor: attachedDescriptor('ios_created_instance', 'created'),
    dependencies: iosDependencies,
  });
  expect(get).toHaveBeenCalledOnce();
  expect(outcome.status).toBe('opened');
});

test('does not connect once the reconnect request is aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  vi.mocked(createIosInstanceClient).mockClear();
  await expect(
    reconnectLimrunAppLogReader({
      instances: { ios: ATTACHED_ACCESS },
      descriptor: attachedDescriptor(),
      dependencies: iosDependencies,
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  expect(vi.mocked(createIosInstanceClient)).not.toHaveBeenCalled();
});

test('releases a reader acquired after reconnect cancellation', async () => {
  const controller = new AbortController();
  const dispose = vi.fn(async () => {
    throw new Error('reader disposal failed');
  });
  iosClient.disconnect.mockClear();
  await expect(
    reconnectLimrunAppLogReader({
      instances: { ios: ATTACHED_ACCESS },
      descriptor: attachedDescriptor(),
      dependencies: {
        ...iosDependencies,
        ios: {
          ...iosDependencies.ios,
          createAppLogReader: () => {
            controller.abort(new Error('recovery ended'));
            return { readLogs: iosClient.appLogTail, [Symbol.asyncDispose]: dispose };
          },
        },
      },
      signal: controller.signal,
    }),
  ).rejects.toThrow('recovery ended');
  expect(dispose).toHaveBeenCalledOnce();
  expect(iosClient.disconnect).toHaveBeenCalledOnce();
});

test('names an attached Android instance that refuses the reconnect', async () => {
  vi.mocked(createAndroidInstanceClient).mockRejectedValueOnce(new Error('refused'));
  await expect(
    reconnectLimrunAppLogReader({
      instances: { android: { ...ATTACHED_ACCESS, adbUrl: 'wss://attached.example/adb' } },
      descriptor: { ...attachedDescriptor(), platform: 'android' },
      dependencies: iosDependencies,
    }),
  ).rejects.toMatchObject({ details: { reason: 'limrun_attach_unanswered' } });
});

test('disconnects the acquired iOS client when reader construction fails', async () => {
  iosClient.disconnect.mockClear();
  await expect(
    reconnectLimrunAppLogReader({
      instances: { ios: ATTACHED_ACCESS },
      descriptor: attachedDescriptor(),
      dependencies: {
        ...iosDependencies,
        ios: {
          ...iosDependencies.ios,
          createAppLogReader: () => {
            throw new Error('reader unavailable');
          },
        },
      },
    }),
  ).rejects.toThrow('reader unavailable');
  expect(iosClient.disconnect).toHaveBeenCalledOnce();
});

test('scrubs an iOS device-info failure while reconnecting the app log', async () => {
  const token = 'syntheticInstanceCredential';
  vi.mocked(createIosInstanceClient).mockRejectedValueOnce(
    new Error('deviceInfo refused ' + token),
  );
  await expect(
    reconnectLimrunAppLogReader({
      limrun: {
        iosInstances: {
          get: async () => ({
            metadata: { labels: { provider: 'limrun', leaseId: 'lease-a' } },
            status: { state: 'ready', apiUrl: 'https://instance', token },
          }),
        },
      } as never,
      descriptor: {
        transport: 'limrun-log-poller',
        platform: 'ios',
        leaseId: 'lease-a',
        instanceId: 'instance-a',
        ownership: 'created',
        appBundleId: 'com.example.app',
        outputPath: '/sessions/one/app.log',
      },
      dependencies: iosDependencies,
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'deviceInfo refused [REDACTED]',
    details: { reason: 'limrun_instance_command_failed' },
  });
});
