import { writeFile } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import type { AppleAppDeploymentExecutor } from '@agent-device/contracts/app-deployment-runtime';
import type {
  AppleToolRequest,
  HostCommandResult,
} from '@agent-device/contracts/platform-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { execFailureDetails } from '@agent-device/host-kit/command';
import { assertRejectsAppError } from '../__tests__/app-error.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { appleAppDeploymentFacts, createAppleAppDeploymentOperations } from './runtime.ts';

/**
 * Mirrors runXcrun's own contract (host-kit exec.ts): a non-zero exit rejects with the same
 * `execFailureDetails` shape `createExitError` builds — `processExitError: true` plus `cmd` and
 * `args` — and no hint, unless the request set `allowFailure`. A fake that throws a bare
 * COMMAND_FAILED cannot catch a call site that forgot `allowFailure`, or one whose caller drops
 * the stderr excerpt `normalizeError` would otherwise surface (#2785).
 */
function xcrunLikeRun(
  respond: (
    request: AppleToolRequest,
  ) => Readonly<{ stdout: string; stderr: string; exitCode: number }>,
) {
  return vi.fn(async (request: AppleToolRequest): Promise<HostCommandResult> => {
    const result = respond(request);
    if (result.exitCode !== 0 && !request.allowFailure) {
      throw new AppError(
        'COMMAND_FAILED',
        `xcrun exited with code ${result.exitCode}`,
        execFailureDetails(result, { cmd: 'xcrun', args: [request.tool, ...request.args] }),
      );
    }
    return result;
  });
}

function appleDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    platform: 'apple',
    appleOs: 'ios',
    id: 'apple-deployment-fact',
    name: 'Apple',
    kind: 'simulator',
    target: 'mobile',
    booted: true,
    ...overrides,
  };
}

async function withoutInvalidatingAppResolutionCache<Result>(
  _device: DeviceInfo,
  operation: () => Promise<Result>,
): Promise<Result> {
  return await operation();
}

function bootedSimulatorListResult(
  request: AppleToolRequest,
): Readonly<{ stdout: string; stderr: string; exitCode: number }> {
  return {
    stdout: request.args.includes('list')
      ? '{"devices":{"runtime":[{"udid":"apple-deployment-fact","state":"Booted"}]}}'
      : '',
    stderr: '',
    exitCode: 0,
  };
}

function deploymentHost(
  appleDeployment: AppleAppDeploymentExecutor,
  run = xcrunLikeRun((request) => ({
    stdout: request.args.includes('list')
      ? '{"devices":{"runtime":[{"udid":"apple-deployment-fact","state":"Booted"}]}}'
      : '',
    stderr: '',
    exitCode: 0,
  })),
): PlatformRuntimeHost {
  return {
    appleDeployment,
    appleTools: { isXcrunAvailable: async () => true, run },
    commands: {
      which: async () => undefined,
      run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    temporaryFiles: {
      create: async ({ suffix }: { suffix: string }) => ({
        path: `/tmp/value${suffix}`,
        readText: async () => '',
        writeText: async () => {},
        [Symbol.asyncDispose]: async () => {},
      }),
    },
    deviceReadiness: {
      applePhysical: { ensureConnected: async () => {} },
      appleAutomation: {
        keepHot: () => {},
        markBooted: () => {},
        wasRecentlyObservedBooted: async () => false,
      },
      androidEmulator: {
        discover: async () => [],
        launch: async () => 1,
        terminate: async () => {},
      },
    },
  } as unknown as PlatformRuntimeHost;
}

test.each([
  ['iOS simulator', appleDevice(), true, true, undefined],
  ['legacy unstamped iOS simulator', appleDevice({ appleOs: undefined }), true, true, undefined],
  [
    'iOS CoreDevice physical device',
    appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    true,
    false,
    'unsupported-device-kind',
  ],
  [
    'iOS XCTest physical device',
    appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'xctest' }),
    false,
    false,
    'unsupported-device-backend',
  ],
  ['iPadOS simulator', appleDevice({ appleOs: 'ipados' }), true, true, undefined],
  [
    'iPadOS CoreDevice physical device',
    appleDevice({ appleOs: 'ipados', kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    true,
    false,
    'unsupported-device-kind',
  ],
  [
    'iPadOS XCTest physical device',
    appleDevice({ appleOs: 'ipados', kind: 'device', iosPhysicalDeviceBackend: 'xctest' }),
    false,
    false,
    'unsupported-device-backend',
  ],
  ['tvOS simulator', appleDevice({ appleOs: 'tvos', target: 'tv' }), true, true, undefined],
  [
    'tvOS CoreDevice physical device',
    appleDevice({
      appleOs: 'tvos',
      kind: 'device',
      target: 'tv',
      iosPhysicalDeviceBackend: 'coredevice',
    }),
    true,
    false,
    'unsupported-device-kind',
  ],
  [
    'tvOS XCTest physical device',
    appleDevice({
      appleOs: 'tvos',
      kind: 'device',
      target: 'tv',
      iosPhysicalDeviceBackend: 'xctest',
    }),
    false,
    false,
    'unsupported-device-backend',
  ],
  ['visionOS simulator', appleDevice({ appleOs: 'visionos' }), true, true, undefined],
  [
    'visionOS CoreDevice physical device',
    appleDevice({ appleOs: 'visionos', kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    true,
    false,
    'unsupported-device-kind',
  ],
  [
    'visionOS XCTest physical device',
    appleDevice({ appleOs: 'visionos', kind: 'device', iosPhysicalDeviceBackend: 'xctest' }),
    false,
    false,
    'unsupported-device-backend',
  ],
  [
    'macOS host',
    appleDevice({ appleOs: 'macos', kind: 'device', target: 'desktop' }),
    false,
    false,
    'unsupported-platform-leaf',
  ],
  [
    'macOS simulator sentinel',
    appleDevice({ appleOs: 'macos', kind: 'simulator', target: 'desktop' }),
    false,
    false,
    'unsupported-platform-leaf',
  ],
  [
    'invalid Apple emulator kind',
    appleDevice({ kind: 'emulator' }),
    false,
    false,
    'unsupported-device-kind',
  ],
] as const)(
  'classifies deployment facts for the %s denominator cell',
  (_name, device, deployAvailable, pushAvailable, unavailableReason) => {
    const facts = appleAppDeploymentFacts(device);
    for (const operation of [
      facts.deployApp,
      facts.materializeAppSource,
      facts.deployMaterializedApp,
    ]) {
      expect(operation.available).toBe(deployAvailable);
    }
    expect(facts.uninstallApp).toBe(facts.deployApp);
    expect(facts.sendPushNotification.available).toBe(pushAvailable);
    if (unavailableReason) {
      expect(deployAvailable ? facts.sendPushNotification : facts.deployApp).toMatchObject({
        reason: unavailableReason,
      });
    }
    if (device.iosPhysicalDeviceBackend === 'xctest') {
      expect(facts.deployApp).toMatchObject({ hint: expect.stringContaining('CoreDevice-backed') });
    }
  },
);

test('exposes only fact-admitted Apple deployment operations', async () => {
  const cleanup = vi.fn(async () => {});
  const prepareArtifact = vi.fn(async () => ({
    installablePath: '/tmp/App.app',
    bundleId: 'com.example.app',
    appName: 'Example',
    cleanup,
  }));
  const resolveAppBundleId = vi.fn(async () => 'com.example.replaced');
  const executor = {
    prepareArtifact,
    resolveAppBundleId,
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = vi.fn(async (request: { args: readonly string[] }) => ({
    stdout: request.args.includes('list')
      ? '{"devices":{"runtime":[{"udid":"apple-deployment-fact","state":"Booted"}]}}'
      : '',
    stderr: '',
    exitCode: 0,
  }));
  const host = deploymentHost(executor, run);
  const device = appleDevice();
  const signal = new AbortController().signal;
  const operations = createAppleAppDeploymentOperations({
    host,
    device,
    signal,
  });

  await operations.deployApp?.({
    app: 'com.example.app',
    appPath: '/tmp/App.app',
    replaceExisting: false,
  });
  const artifact = await operations.materializeAppSource?.({
    source: { kind: 'path', path: '/tmp/App.app' },
  });
  await operations.deployMaterializedApp?.({ artifact: artifact! });
  await operations.sendPushNotification?.({ appId: 'com.example.app', payload: {} });
  await operations.deployApp?.({
    app: 'com.example.replaced',
    appPath: '/tmp/App.app',
    replaceExisting: true,
  });

  expect(prepareArtifact).toHaveBeenCalledTimes(3);
  expect(run.mock.calls.filter(([request]) => request.args.includes('install'))).toHaveLength(3);
  expect(run.mock.calls.filter(([request]) => request.args.includes('uninstall'))).toHaveLength(1);
  expect(run.mock.calls.filter(([request]) => request.args.includes('push'))).toHaveLength(1);
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(resolveAppBundleId).toHaveBeenCalledWith(device, 'com.example.replaced');
  expect(prepareArtifact).toHaveBeenNthCalledWith(
    1,
    { source: { kind: 'path', path: '/tmp/App.app' } },
    expect.objectContaining({ appIdentifierHint: 'com.example.app' }),
  );
  expect(prepareArtifact).toHaveBeenNthCalledWith(
    2,
    { source: { kind: 'path', path: '/tmp/App.app' } },
    expect.not.objectContaining({ appIdentifierHint: expect.anything() }),
  );
  expect(
    createAppleAppDeploymentOperations({
      host,
      device: appleDevice({ appleOs: 'macos', kind: 'device', target: 'desktop' }),
      signal: new AbortController().signal,
    }),
  ).toEqual({});
});

test('physical iOS install failure surfaces the devicectl Developer Mode hint', async () => {
  const prepareArtifact = vi.fn(async () => ({
    installablePath: '/tmp/App.app',
    bundleId: 'com.example.app',
    appName: 'Example',
    cleanup: vi.fn(async () => {}),
  }));
  const executor = {
    prepareArtifact,
    resolveAppBundleId: vi.fn(),
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = xcrunLikeRun((request) =>
    request.args.includes('install')
      ? {
          stdout: '',
          stderr: 'Unable to install "com.example.app": Developer Mode is disabled on this device.',
          exitCode: 1,
        }
      : { stdout: '', stderr: '', exitCode: 0 },
  );
  const host = deploymentHost(executor, run);
  const device = appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' });
  const operations = createAppleAppDeploymentOperations({
    host,
    device,
    signal: new AbortController().signal,
  });

  await assertRejectsAppError(
    async () =>
      await operations.deployApp?.({
        app: 'com.example.app',
        appPath: '/tmp/App.app',
        replaceExisting: false,
      }),
    {
      code: 'COMMAND_FAILED',
      hint: /Developer Mode/,
      normalizedMessage: /Developer Mode is disabled on this device/,
    },
  );
  expect(run.mock.calls.some(([request]) => request.args.includes('install'))).toBe(true);
});

test('simulator install failure surfaces the simctl stderr excerpt with no devicectl hint', async () => {
  const prepareArtifact = vi.fn(async () => ({
    installablePath: '/tmp/App.app',
    bundleId: 'com.example.app',
    appName: 'Example',
    cleanup: vi.fn(async () => {}),
  }));
  const executor = {
    prepareArtifact,
    resolveAppBundleId: vi.fn(),
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = xcrunLikeRun((request) =>
    request.args.includes('install')
      ? {
          stdout: '',
          stderr: 'Failed to install the requested application',
          exitCode: 1,
        }
      : bootedSimulatorListResult(request),
  );
  const host = deploymentHost(executor, run);
  const device = appleDevice();
  const operations = createAppleAppDeploymentOperations({
    host,
    device,
    signal: new AbortController().signal,
  });

  await assertRejectsAppError(
    async () =>
      await operations.deployApp?.({
        app: 'com.example.app',
        appPath: '/tmp/App.app',
        replaceExisting: false,
      }),
    {
      code: 'COMMAND_FAILED',
      normalizedMessage: /Failed to install the requested application/,
      hint: null,
    },
  );
  const [request] = run.mock.calls.find(([call]) => call.args.includes('install'))!;
  expect(request.allowFailure).toBe(true);
});

test('simulator push failure surfaces the simctl stderr excerpt', async () => {
  const executor = {
    prepareArtifact: vi.fn(),
    resolveAppBundleId: vi.fn(),
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = xcrunLikeRun((request) =>
    request.args.includes('push')
      ? {
          stdout: '',
          stderr: 'Invalid device state: Booted',
          exitCode: 1,
        }
      : bootedSimulatorListResult(request),
  );
  const host = deploymentHost(executor, run);
  const device = appleDevice();
  const operations = createAppleAppDeploymentOperations({
    host,
    device,
    signal: new AbortController().signal,
  });

  await assertRejectsAppError(
    async () => await operations.sendPushNotification?.({ appId: 'com.example.app', payload: {} }),
    {
      code: 'COMMAND_FAILED',
      normalizedMessage: /Invalid device state: Booted/,
      hint: null,
    },
  );
  const [request] = run.mock.calls.find(([call]) => call.args.includes('push'))!;
  expect(request.allowFailure).toBe(true);
});

test('physical iOS uninstall failure surfaces the devicectl Developer Mode hint', async () => {
  const resolveAppBundleId = vi.fn(async () => 'com.example.app');
  const executor = {
    prepareArtifact: vi.fn(async () => ({
      installablePath: '/tmp/replacement.app',
      cleanup: async () => {},
    })),
    resolveAppBundleId,
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = xcrunLikeRun((request) =>
    request.args.includes('uninstall')
      ? {
          stdout: '',
          stderr:
            'Unable to uninstall "com.example.app": Developer Mode is disabled on this device.',
          exitCode: 1,
        }
      : { stdout: '', stderr: '', exitCode: 0 },
  );
  const host = deploymentHost(executor, run);
  const device = appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' });
  const operations = createAppleAppDeploymentOperations({
    host,
    device,
    signal: new AbortController().signal,
  });

  await assertRejectsAppError(
    async () =>
      await withAppleToolProvider(
        createLocalAppleToolProvider({
          runCommand: async () => ({ stdout: '', stderr: 'no listing', exitCode: 1 }),
        }),
        async () =>
          await operations.deployApp?.({
            app: 'com.example.app',
            appPath: '/tmp/replacement.app',
            replaceExisting: true,
          }),
      ),
    {
      code: 'COMMAND_FAILED',
      hint: /Developer Mode/,
      normalizedMessage: /Developer Mode is disabled on this device/,
    },
  );
  expect(run.mock.calls.some(([request]) => request.args.includes('uninstall'))).toBe(true);
});

test('reinstall tolerates an already-missing iOS simulator uninstall with mixed-case stderr and still installs', async () => {
  const resolveAppBundleId = vi.fn(async () => 'com.example.app');
  const prepareArtifact = vi.fn(async () => ({
    installablePath: '/tmp/App.app',
    bundleId: 'com.example.app',
    appName: 'Example',
    cleanup: vi.fn(async () => {}),
  }));
  const executor = {
    prepareArtifact,
    resolveAppBundleId,
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const run = xcrunLikeRun((request) => {
    if (request.args.includes('uninstall')) {
      return { stdout: '', stderr: 'ERROR: App Not Installed', exitCode: 1 };
    }
    return bootedSimulatorListResult(request);
  });
  const host = deploymentHost(executor, run);
  const operations = createAppleAppDeploymentOperations({
    host,
    device: appleDevice(),
    signal: new AbortController().signal,
  });

  await expect(
    operations.deployApp?.({
      app: 'com.example.app',
      appPath: '/tmp/App.app',
      replaceExisting: true,
    }),
  ).resolves.toMatchObject({ bundleId: 'com.example.app' });

  expect(run.mock.calls.some(([request]) => request.args.includes('uninstall'))).toBe(true);
  expect(run.mock.calls.some(([request]) => request.args.includes('install'))).toBe(true);
});

function reinstallHarness(options: {
  prepare?: (signal: AbortSignal) => Promise<void>;
  uninstallExitCode?: number;
  signal?: AbortSignal;
}) {
  const events: string[] = [];
  const signal = options.signal ?? new AbortController().signal;
  const executor: AppleAppDeploymentExecutor = {
    withInvalidatedAppResolutionCache: async (_device, operation) => await operation(),
    resolveAppBundleId: async () => 'com.example.replaced',
    prepareArtifact: (async (
      _input: unknown,
      { signal: prepareSignal }: { signal: AbortSignal },
    ) => {
      events.push('prepare');
      await options.prepare?.(prepareSignal);
      return {
        installablePath: '/tmp/App.app',
        cleanup: async () => {
          events.push('cleanup');
        },
      };
    }) as AppleAppDeploymentExecutor['prepareArtifact'],
  };
  const run = xcrunLikeRun((request) => {
    if (request.args[0] === 'uninstall') {
      events.push('uninstall');
      return { stdout: '', stderr: 'boom', exitCode: options.uninstallExitCode ?? 0 };
    }
    if (request.args[0] === 'install') events.push('install');
    return bootedSimulatorListResult(request);
  });
  const operations = createAppleAppDeploymentOperations({
    host: deploymentHost(executor, run),
    device: appleDevice(),
    signal,
  });
  const reinstall = () =>
    operations.deployApp!({
      app: 'com.example.replaced',
      appPath: '/tmp/replacement.app',
      replaceExisting: true,
    });
  return { events, reinstall };
}

test('reinstall keeps the installed app when the replacement cannot be prepared', async () => {
  const { events, reinstall } = reinstallHarness({
    prepare: async () => {
      throw new Error('replacement artifact is invalid');
    },
  });

  await expect(reinstall()).rejects.toThrow('replacement artifact is invalid');

  expect(events).toEqual(['prepare']);
});

test('reinstall keeps the installed app when cancelled during preparation', async () => {
  const controller = new AbortController();
  const { events, reinstall } = reinstallHarness({
    signal: controller.signal,
    prepare: async (signal) => {
      controller.abort(new Error('cancelled'));
      signal.throwIfAborted();
    },
  });

  await expect(reinstall()).rejects.toThrow('cancelled');

  expect(events).toEqual(['prepare']);
});

test('reinstall releases the prepared replacement when cancelled after preparation', async () => {
  const controller = new AbortController();
  const cancellation = new Error('cancelled after preparation');
  const { events, reinstall } = reinstallHarness({
    signal: controller.signal,
    prepare: async () => {
      controller.abort(cancellation);
    },
  });

  await expect(reinstall()).rejects.toBe(cancellation);

  expect(events).toEqual(['prepare', 'cleanup']);
});

test('reinstall releases the prepared replacement when uninstall fails', async () => {
  const { events, reinstall } = reinstallHarness({ uninstallExitCode: 1 });

  await expect(reinstall()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });

  expect(events).toEqual(['prepare', 'uninstall', 'cleanup']);
});

test('clears a concurrently repopulated fuzzy resolution after a preparation-failed Apple reinstall', async () => {
  const cachedResolutions = new Map([['Maps', 'com.example.stale-before-resolution']]);
  let nextResolution = 'com.example.current';
  const resolveFuzzyTarget = vi.fn(async (target: string) => {
    const resolved = cachedResolutions.get(target) ?? nextResolution;
    cachedResolutions.set(target, resolved);
    return resolved;
  });
  const invalidateDuringResolution = async <Result>(operation: () => Promise<Result>) => {
    cachedResolutions.clear();
    try {
      return await operation();
    } finally {
      cachedResolutions.clear();
    }
  };
  const resolveAppBundleId = vi.fn(
    async (_device: DeviceInfo, app: string) =>
      await invalidateDuringResolution(async () => {
        const bundleId = await resolveFuzzyTarget(app);
        expect(bundleId).toBe('com.example.current');
        return bundleId;
      }),
  );
  const prepareArtifact = vi.fn(async () => {
    const repopulate = Promise.resolve().then(async () => {
      nextResolution = 'com.example.stale-during-preparation';
      await resolveFuzzyTarget('Maps');
    });
    await repopulate;
    throw new Error('replacement artifact is invalid');
  });
  const withInvalidatedAppResolutionCache = vi.fn(
    async <Result>(_device: DeviceInfo, operation: () => Promise<Result>): Promise<Result> => {
      cachedResolutions.clear();
      try {
        return await operation();
      } finally {
        cachedResolutions.clear();
      }
    },
  );
  const executor = {
    prepareArtifact,
    resolveAppBundleId,
    withInvalidatedAppResolutionCache,
  } as AppleAppDeploymentExecutor;
  const operations = createAppleAppDeploymentOperations({
    host: deploymentHost(executor),
    device: appleDevice(),
    signal: new AbortController().signal,
  });

  await expect(
    operations.deployApp?.({
      app: 'Maps',
      appPath: '/tmp/replacement.app',
      replaceExisting: true,
    }),
  ).rejects.toThrow('replacement artifact is invalid');

  expect(cachedResolutions).toEqual(new Map());
  expect(withInvalidatedAppResolutionCache).toHaveBeenCalledOnce();
  expect(resolveFuzzyTarget).toHaveBeenCalledTimes(2);
});

test.each([
  [
    'iOS simulator',
    appleDevice(),
    ['simctl', 'uninstall', 'apple-deployment-fact', 'com.example.app'],
  ],
  [
    'physical iOS CoreDevice',
    appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    [
      'devicectl',
      'device',
      'uninstall',
      'app',
      '--device',
      'apple-deployment-fact',
      'com.example.app',
    ],
  ],
] as const)(
  'uninstall on the %s removes an installed bundle and skips a missing one',
  async (_name, device, argv) => {
    const resolveAppBundleId = vi.fn(async () => 'com.example.app');
    const run = xcrunLikeRun(bootedSimulatorListResult);
    const operations = createAppleAppDeploymentOperations({
      host: deploymentHost(
        {
          resolveAppBundleId,
          withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
        } as unknown as AppleAppDeploymentExecutor,
        run,
      ),
      device,
      signal: new AbortController().signal,
    });
    const uninstalls = () =>
      run.mock.calls
        .map(([request]) => [request.tool, ...request.args])
        .filter((call) => call.includes('uninstall'));

    await expect(operations.uninstallApp?.({ app: 'Example' })).resolves.toEqual({
      wasInstalled: true,
      bundleId: 'com.example.app',
    });
    expect(resolveAppBundleId).toHaveBeenCalledWith(device, 'Example', { installedOnly: true });
    expect(uninstalls()).toEqual([argv]);

    resolveAppBundleId.mockRejectedValue(new AppError('APP_NOT_INSTALLED', 'No app found'));
    await expect(operations.uninstallApp?.({ app: 'com.example.gone' })).resolves.toEqual({
      wasInstalled: false,
    });
    await expect(operations.uninstallApp?.({ app: 'Gone' })).rejects.toMatchObject({
      code: 'APP_NOT_INSTALLED',
    });
    expect(uninstalls()).toEqual([argv]);
  },
);

test.each([false, true])(
  'reinstall prepares the replacement before clearing the old app and installing with a hosted installer: %s',
  async (hosted) => {
    const events: string[] = [];
    const artifact = {
      installablePath: '/tmp/new.app',
      bundleId: 'com.example.app',
      cleanup: async () => {
        events.push('cleanup');
      },
    };
    const executor: AppleAppDeploymentExecutor = {
      withInvalidatedAppResolutionCache: async (_device, operation) => {
        events.push('invalidate-before');
        try {
          return await operation();
        } finally {
          events.push('invalidate-after');
        }
      },
      resolveAppBundleId: async () => 'com.example.app',
      prepareArtifact: async () => {
        events.push('materialize');
        return artifact;
      },
    };
    const host = deploymentHost(
      executor,
      xcrunLikeRun((request) => {
        if (request.args[0] === 'uninstall') events.push('uninstall');
        if (request.args[0] === 'install') events.push('native-install');
        return bootedSimulatorListResult(request);
      }),
    );
    const operations = createAppleAppDeploymentOperations({
      host,
      device: appleDevice(),
      signal: new AbortController().signal,
      ...(hosted
        ? {
            install: async () => {
              events.push('hosted-install');
              return { bundleId: 'com.example.app' };
            },
          }
        : {}),
    });
    expect(
      await operations.deployApp!({
        app: 'Example',
        appPath: '/tmp/new.app',
        replaceExisting: true,
      }),
    ).toEqual({ bundleId: 'com.example.app', launchTarget: 'com.example.app' });
    expect(events).toEqual([
      'invalidate-before',
      'materialize',
      'uninstall',
      hosted ? 'hosted-install' : 'native-install',
      'cleanup',
      'invalidate-after',
    ]);
  },
);

test.each([
  [{}, { bundleId: 'com.example.app', appName: 'Example', launchTarget: 'com.example.app' }],
  [
    { bundleId: 'com.installed.app' },
    { bundleId: 'com.installed.app', appName: 'Example', launchTarget: 'com.installed.app' },
  ],
  [
    { bundleId: 'com.installed.app', appName: 'Installed', launchTarget: 'installed://home' },
    { bundleId: 'com.installed.app', appName: 'Installed', launchTarget: 'installed://home' },
  ],
])(
  'hosted install preserves metadata and fills artifact defaults: %j',
  async (result, expected) => {
    const run = xcrunLikeRun(bootedSimulatorListResult);
    const operations = createAppleAppDeploymentOperations({
      host: deploymentHost({} as AppleAppDeploymentExecutor, run),
      device: appleDevice(),
      signal: new AbortController().signal,
      install: async () => result,
    });
    await expect(
      operations.deployMaterializedApp!({
        artifact: {
          installablePath: '/tmp/Example.app',
          bundleId: 'com.example.app',
          appName: 'Example',
          cleanup: async () => {},
        },
      }),
    ).resolves.toEqual(expected);
    expect(run).not.toHaveBeenCalled();
  },
);

const OTHER_APPS = ['com.apple.Preferences', 'com.example.app.widget'];

test.each([
  ['is absent', OTHER_APPS, true],
  ['is absent but the request was cancelled meanwhile', OTHER_APPS, false, true],
  ['is still listed', [...OTHER_APPS, 'com.example.app'], false],
  ['cannot be looked up', undefined, false],
  ['is looked up in an unreadable listing', [], false],
])(
  'a failed physical uninstall when the app %s',
  async (_name, listed, succeeds, cancels = false) => {
    const executor = {
      resolveAppBundleId: async () => 'com.example.app',
      withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
      prepareArtifact: async () => ({
        installablePath: '/tmp/App.app',
        cleanup: async () => {},
      }),
    } as unknown as AppleAppDeploymentExecutor;
    // The same words mean a missing phone or a missing app, so they decide nothing.
    const run = xcrunLikeRun((request) =>
      request.args.includes('uninstall')
        ? { stdout: '', stderr: 'com.example.app not found', exitCode: 1 }
        : { stdout: '', stderr: '', exitCode: 0 },
    );
    const runCommand = async (_cmd: string, args: readonly string[]) => {
      expect(args).toEqual(expect.arrayContaining(['info', 'apps', '--include-all-apps']));
      if (!listed) return { stdout: '', stderr: 'The device disconnected.', exitCode: 1 };
      if (cancels) controller.abort();
      const apps = listed.map((bundleIdentifier) => ({ bundleIdentifier }));
      await writeFile(
        args[args.indexOf('--json-output') + 1]!,
        JSON.stringify({ result: { apps } }),
      );
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    let controller = new AbortController();
    const bind = () => {
      controller = new AbortController();
      return createAppleAppDeploymentOperations({
        host: deploymentHost(executor, run),
        device: appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
        signal: controller.signal,
      });
    };
    const uninstall = () => bind().uninstallApp!({ app: 'com.example.app' });
    const reinstall = () =>
      bind().deployApp!({
        app: 'com.example.app',
        appPath: '/tmp/App.app',
        replaceExisting: true,
      });

    await withAppleToolProvider(createLocalAppleToolProvider({ runCommand }), async () => {
      for (const operation of [uninstall, reinstall]) {
        if (succeeds) await operation();
        else {
          await assertRejectsAppError(operation, {
            code: 'COMMAND_FAILED',
            normalizedMessage: /com\.example\.app not found/,
          });
        }
      }
    });
    const installs = run.mock.calls.filter(([request]) => request.args.includes('install'));
    expect(installs).toHaveLength(succeeds ? 1 : 0);
  },
);

test('a phone lost between uninstall and install does not report an undispatched reinstall', async () => {
  const executor = {
    prepareArtifact: vi.fn(async () => ({
      installablePath: '/tmp/App.app',
      cleanup: async () => {},
    })),
    resolveAppBundleId: vi.fn(async () => 'com.example.app'),
    withInvalidatedAppResolutionCache: withoutInvalidatingAppResolutionCache,
  } as unknown as AppleAppDeploymentExecutor;
  const refusal = () =>
    new AppError('COMMAND_FAILED', 'iOS device is not ready for automation', { dispatched: 'no' });
  const run = xcrunLikeRun(() => ({ stdout: '', stderr: '', exitCode: 0 }));
  const reinstall = async (ensureConnected: () => Promise<void>) => {
    const host = deploymentHost(executor, run);
    const operations = createAppleAppDeploymentOperations({
      host: {
        ...host,
        deviceReadiness: { ...host.deviceReadiness, applePhysical: { ensureConnected } },
      },
      device: appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
      signal: new AbortController().signal,
    });
    await operations.deployApp?.({
      app: 'com.example.app',
      appPath: '/tmp/App.app',
      replaceExisting: true,
    });
  };

  await assertRejectsAppError(() => reinstall(vi.fn().mockRejectedValue(refusal())), {
    code: 'COMMAND_FAILED',
    dispatched: 'no',
  });
  expect(run).not.toHaveBeenCalled();
  await assertRejectsAppError(
    () => reinstall(vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(refusal())),
    { code: 'COMMAND_FAILED', dispatched: 'unknown' },
  );
  expect(run.mock.calls.map(([request]) => request.args.slice(0, 2))).toEqual([
    ['device', 'uninstall'],
  ]);
});
