import type { AppLogOutputSink, AppLogRuntimeHost } from '@agent-device/contracts/app-log-runtime';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { expect, test, vi } from 'vitest';
import { startAppleAppLogs } from './start.ts';
import { appleDevice, hostFixture } from './runtime.fixtures.ts';

test('a host log handle retries failed output disposal after its process exited', async () => {
  const dispose = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Close unavailable'));
  const terminate = vi.fn(async () => {});
  const disposeProcess = vi.fn(async () => {});
  const fixture = hostFixture({
    startProcess: async () => ({
      wait: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
      terminate,
      [Symbol.asyncDispose]: disposeProcess,
    }),
  });
  const host = {
    ...fixture.host,
    outputs: {
      ...fixture.host.outputs,
      openAppend: async () => ({ write: async () => {}, [Symbol.asyncDispose]: dispose }),
    },
  };
  const started = await startAppleAppLogs(
    host,
    appleDevice({ appleOs: 'macos', kind: 'device' }),
    startInput(),
    localRuntimeOwner('apple'),
  );
  const handle = started.pendingHandle.transfer();
  await expect(handle.finish()).resolves.toMatchObject({ status: 'cleanup-pending' });
  await handle[Symbol.asyncDispose]();
  await handle[Symbol.asyncDispose]();
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(terminate).toHaveBeenCalledOnce();
  expect(disposeProcess).toHaveBeenCalledOnce();
});

test('a failed host log stream releases its resources on stop', async () => {
  const stream = Promise.withResolvers<never>();
  const fixture = hostFixture({
    startProcess: async () => ({
      wait: stream.promise,
      terminate: async () => {},
      [Symbol.asyncDispose]: async () => {},
    }),
  });
  const started = await startAppleAppLogs(
    fixture.host,
    appleDevice({ appleOs: 'macos', kind: 'device' }),
    startInput(),
    localRuntimeOwner('apple'),
  );
  const handle = started.pendingHandle.transfer();
  stream.reject(new Error('stream failed'));
  await vi.waitFor(() => expect(handle.inspect().state).toBe('failed'));
  await expect(handle.finish()).resolves.toMatchObject({ status: 'completed' });
  expect(fixture.outputDisposed()).toBe(true);
});

test('a failed log write prevents capture completion after the process is released', async () => {
  const failure = new Error('sink unavailable');
  const fixture = hostFixture({
    startProcess: async ({ output }) => ({
      wait: output.write('line').then(() => ({ stdout: '', stderr: '', exitCode: 0 })),
      terminate: async () => {},
      [Symbol.asyncDispose]: async () => {},
    }),
  });
  const openAppend = fixture.host.outputs.openAppend;
  const host = {
    ...fixture.host,
    outputs: {
      ...fixture.host.outputs,
      openAppend: async (pathname: string) => ({
        ...(await openAppend(pathname)),
        write: async () => {
          throw failure;
        },
      }),
    },
  };
  const started = await startAppleAppLogs(
    host,
    appleDevice({ appleOs: 'macos', kind: 'device' }),
    startInput(),
    localRuntimeOwner('apple'),
  );
  const handle = started.pendingHandle.transfer();
  await expect(handle.finish()).resolves.toMatchObject({ status: 'cleanup-pending' });
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  expect(fixture.outputDisposed()).toBe(true);
});

test('cancellation during host log launch rolls back the acquired process and sink', async () => {
  const controller = new AbortController();
  const reason = new Error('launch cancelled');
  const stream = launchingStream({ exited: true });
  const fixture = hostFixture({
    startProcess: async (request) => {
      controller.abort(reason);
      return await stream.start(request);
    },
  });
  await expect(
    startAppleAppLogs(
      fixture.host,
      appleDevice({ appleOs: 'macos', kind: 'device' }),
      startInput(),
      localRuntimeOwner('apple'),
      controller.signal,
    ),
  ).rejects.toBe(reason);
  expect(stream.disposed()).toBe(true);
  expect(fixture.outputDisposed()).toBe(true);
});

// The live stream is scoped by the install path the container lookup names — the same scope
// history uses — and no executable-name lookup runs: a shared executable name admits no namesake.
test('simulator start scopes the stream by the install path and runs no plist lookup', async () => {
  const appleToolRun = vi.fn(async () => ({
    stdout: '/tmp/Example.app\n',
    stderr: '',
    exitCode: 0,
  }));
  const commandRun = vi.fn(async (request) => {
    if (request.executable === 'xcrun') throw new Error('raw foreground xcrun must not run');
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const fixture = hostFixture({ appleToolRun, commandRun, failProcessStart: true });

  await expect(
    startAppleAppLogs(
      fixture.host,
      appleDevice(),
      {
        sessionId: 'session',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/app.log',
        fence: { token: 'fence', generation: 1 },
      },
      localRuntimeOwner('apple'),
    ),
  ).rejects.toThrow('start failed');

  expect(appleToolRun).toHaveBeenCalledWith(
    {
      tool: 'simctl',
      args: ['get_app_container', 'apple-1', 'com.example.app', 'app'],
      allowFailure: true,
      timeoutMs: 4_000,
    },
    undefined,
  );
  expect(commandRun).not.toHaveBeenCalled();
  expect(fixture.backgroundCommands[0]).toEqual([
    'xcrun',
    'simctl',
    'spawn',
    'apple-1',
    'log',
    'stream',
    '--style',
    'compact',
    '--level',
    'info',
    '--predicate',
    'processImagePath BEGINSWITH "/tmp/Example.app/"',
  ]);
});

// An unreadable install path refuses the stream: a scope of app id or executable name alone
// would admit another installed app's lines into this session's log.
test('simulator start refuses when the install path cannot be read', async () => {
  const fixture = hostFixture({
    appleToolRun: async () => ({ stdout: '', stderr: '', exitCode: 1 }),
    failProcessStart: true,
  });

  await expect(
    startAppleAppLogs(fixture.host, appleDevice(), startInput(), localRuntimeOwner('apple')),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'simulator-log-scope-unavailable' },
  });
  expect(fixture.backgroundCommands).toHaveLength(0);
});

test('simulator log stream takes the set of the device it streams from', async () => {
  const appleToolRun = vi.fn(async () => ({
    stdout: '/tmp/Example.app\n',
    stderr: '',
    exitCode: 0,
  }));
  const fixture = hostFixture({ appleToolRun, failProcessStart: true });

  await expect(
    startAppleAppLogs(
      fixture.host,
      appleDevice({ simulatorSetPath: '/tmp/scoped-set' }),
      {
        sessionId: 'session',
        lifetimeId: 'lifetime-1',
        appBundleId: 'com.example.app',
        outputPath: '/tmp/app.log',
        fence: { token: 'fence', generation: 1 },
      },
      localRuntimeOwner('apple'),
    ),
  ).rejects.toThrow('start failed');

  expect(appleToolRun).toHaveBeenCalledWith(
    expect.objectContaining({
      args: ['--set', '/tmp/scoped-set', 'get_app_container', 'apple-1', 'com.example.app', 'app'],
    }),
    undefined,
  );
  expect(fixture.backgroundCommands[0]?.slice(0, 8)).toEqual([
    'xcrun',
    'simctl',
    '--set',
    '/tmp/scoped-set',
    'spawn',
    'apple-1',
    'log',
    'stream',
  ]);
});

test('simulator start returns only after the in-simulator stream writes output', async () => {
  const stream = launchingStream();
  const fixture = hostFixture({ startProcess: stream.start, sleep: sleepUntilAborted });

  const starting = startAppleAppLogs(
    fixture.host,
    appleDevice(),
    startInput(),
    localRuntimeOwner('apple'),
  );
  await vi.waitFor(() => expect(stream.output()).toBeDefined());
  await expect(settlesSoon(starting)).resolves.toBe(false);

  await stream.output()!.write('Filtering the log data\n');

  await expect(starting).resolves.toMatchObject({ envelope: expect.anything() });
});

test('simulator start returns when the stream exits before writing output', async () => {
  const stream = launchingStream({ exited: true });
  const fixture = hostFixture({ startProcess: stream.start, sleep: sleepUntilAborted });

  await expect(
    startAppleAppLogs(fixture.host, appleDevice(), startInput(), localRuntimeOwner('apple')),
  ).resolves.toMatchObject({ envelope: expect.anything() });
});

test('simulator start fails with a typed reason when the stream does not launch in time', async () => {
  const stream = launchingStream();
  const fixture = hostFixture({ startProcess: stream.start });

  await expect(
    startAppleAppLogs(fixture.host, appleDevice(), startInput(), localRuntimeOwner('apple')),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'simulator-log-stream-launch-timeout' },
  });
  expect(stream.disposed()).toBe(true);
  expect(fixture.outputDisposed()).toBe(true);
});

test('host log stream start does not wait for output', async () => {
  const stream = launchingStream();
  const fixture = hostFixture({ startProcess: stream.start, sleep: sleepUntilAborted });

  await expect(
    startAppleAppLogs(
      fixture.host,
      appleDevice({ appleOs: 'macos', kind: 'device' }),
      startInput(),
      localRuntimeOwner('apple'),
    ),
  ).resolves.toMatchObject({ envelope: expect.anything() });
});

test('simulator start cancelled before the stream launches terminates the process', async () => {
  const stream = launchingStream();
  const fixture = hostFixture({ startProcess: stream.start, sleep: sleepUntilAborted });
  const controller = new AbortController();
  const reason = new Error('request cancelled');

  const starting = startAppleAppLogs(
    fixture.host,
    appleDevice(),
    startInput(),
    localRuntimeOwner('apple'),
    controller.signal,
  );
  await vi.waitFor(() => expect(stream.output()).toBeDefined());
  controller.abort(reason);

  await expect(starting).rejects.toBe(reason);
  expect(stream.disposed()).toBe(true);
  expect(fixture.outputDisposed()).toBe(true);
});

test.each([
  {
    name: 'a CoreDevice physical iOS device',
    device: appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    relaunched: true,
  },
  { name: 'a host macOS target', device: appleDevice({ appleOs: 'macos', kind: 'device' }) },
])('start on $name reports relaunched only for devicectl console capture', async (scenario) => {
  const fixture = hostFixture({
    appleToolRun: async () => ({
      stdout: 'USAGE: devicectl device process launch --console --terminate-existing',
      stderr: '',
      exitCode: 0,
    }),
  });

  const started = await startAppleAppLogs(
    fixture.host,
    scenario.device,
    startInput(),
    localRuntimeOwner('apple'),
  );

  expect(started.relaunched).toBe(scenario.relaunched);
  if (scenario.relaunched) expect(fixture.backgroundCommands[0]).toContain('--terminate-existing');
});

test('simulator start does not report relaunched', async () => {
  const stream = launchingStream({ exited: true });
  const fixture = hostFixture({ startProcess: stream.start, sleep: sleepUntilAborted });

  const started = await startAppleAppLogs(
    fixture.host,
    appleDevice(),
    startInput(),
    localRuntimeOwner('apple'),
  );

  expect(started.relaunched).toBeUndefined();
});

function startInput() {
  return {
    sessionId: 'session',
    lifetimeId: 'lifetime-1',
    appBundleId: 'com.example.app',
    outputPath: '/tmp/app.log',
    fence: { token: 'fence', generation: 1 },
  };
}

function launchingStream(options: { exited?: boolean } = {}) {
  let output: AppLogOutputSink | undefined;
  let disposed = false;
  const start: AppLogRuntimeHost['processes']['start'] = async (request) => {
    output = request.output;
    return {
      wait: options.exited
        ? Promise.resolve({ stdout: '', stderr: '', exitCode: 1 })
        : new Promise<never>(() => {}),
      terminate: async () => {},
      [Symbol.asyncDispose]: async () => {
        disposed = true;
      },
    };
  };
  return { start, output: () => output, disposed: () => disposed };
}

async function sleepUntilAborted(_milliseconds: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function settlesSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  return settled;
}
