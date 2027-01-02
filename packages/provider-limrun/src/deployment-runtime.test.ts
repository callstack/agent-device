import { expect, test, vi } from 'vitest';
import {
  createLimrunAppDeploymentOperations,
  limrunAppDeploymentFacts,
} from './deployment-runtime.ts';
import { limrunIosDevice, unusedLimrunRuntimeHost } from './runtime.fixtures.ts';

const androidDevice = {
  platform: 'android' as const,
  id: 'limrun:android:lease-a',
  name: 'Limrun Android',
  kind: 'emulator' as const,
  target: 'mobile' as const,
  booted: true,
};

test.each([
  ['iOS simulator', limrunIosDevice],
  ['Android emulator', androidDevice],
] as const)('classifies a direct Limrun deployment fact for %s', (_name, device) => {
  const facts = limrunAppDeploymentFacts(
    { host: unusedLimrunRuntimeHost(), ownsDevice: () => true },
    device,
  );
  for (const operation of [
    facts.deployApp,
    facts.materializeAppSource,
    facts.deployMaterializedApp,
    facts.sendPushNotification,
  ]) {
    expect(operation).toMatchObject({ available: false });
  }
  expect(facts.deployApp).toMatchObject({ reason: 'owner-capability-missing' });
  expect(facts.sendPushNotification).toMatchObject({ reason: 'owner-capability-missing' });
});

test.each([
  ['iOS simulator', limrunIosDevice],
  ['Android emulator', androidDevice],
] as const)('forwards media to the deployment of an active Limrun %s', async (_name, device) => {
  const addMedia = vi.fn(async () => ({ fileName: 'photo.jpg' }));
  const unused = async (): Promise<never> => {
    throw new Error('media add must not deploy an app');
  };
  const options = {
    host: unusedLimrunRuntimeHost(),
    ownsDevice: () => true,
    bindDeployment: async () => ({
      deployApp: unused,
      materializeAppSource: unused,
      deployMaterializedApp: unused,
      uninstallApp: unused,
      addMedia,
    }),
  };
  expect(limrunAppDeploymentFacts(options, device).addMedia).toEqual({ available: true });
  const operations = createLimrunAppDeploymentOperations(
    options,
    device,
    new AbortController().signal,
  );
  const photo = { path: '/tmp/photo.jpg', name: 'photo', kind: 'photo', extension: 'jpg' } as const;
  await expect(operations.addMedia!(photo)).resolves.toEqual({ fileName: 'photo.jpg' });
  expect(addMedia).toHaveBeenCalledExactlyOnceWith(photo);
});

test('refuses push and media on a Limrun watchOS simulator while deployment stays available', () => {
  const watch = { ...limrunIosDevice, appleOs: 'watchos' as const };
  const facts = limrunAppDeploymentFacts(
    {
      host: unusedLimrunRuntimeHost(),
      ownsDevice: () => true,
      bindDeployment: async () => ({}),
    },
    watch,
  );
  expect(facts.deployApp).toEqual({ available: true });
  for (const operation of [facts.sendPushNotification, facts.addMedia]) {
    expect(operation).toMatchObject({ available: false, reason: 'unsupported-provider-mode' });
  }
});

test.each([
  ['iOS simulator', limrunIosDevice],
  ['Android emulator', androidDevice],
] as const)(
  'uses an admitted direct Limrun deployment runtime for %s without a local fallback',
  async (_name, device) => {
    const deployApp = vi.fn(async () =>
      device.platform === 'apple'
        ? { bundleId: 'com.example.app', launchTarget: 'com.example.app' }
        : { packageName: 'com.example.app', launchTarget: 'com.example.app' },
    );
    const deployMaterializedApp = vi.fn(async () =>
      device.platform === 'apple'
        ? { bundleId: 'com.example.app', launchTarget: 'com.example.app' }
        : { packageName: 'com.example.app', launchTarget: 'com.example.app' },
    );
    const materializeApple = vi.fn(async () => ({
      installablePath: '/tmp/App.app',
      cleanup: async () => {},
    }));
    const materializeAndroid = vi.fn(async () => ({
      installablePath: '/tmp/app.apk',
      cleanup: async () => {},
    }));
    const sendPushNotification = vi.fn(async () => ({}));
    const base = unusedLimrunRuntimeHost();
    const options = {
      host: {
        ...base,
        appleDeployment: { ...base.appleDeployment, prepareArtifact: materializeApple },
        androidDeployment: { ...base.androidDeployment, prepareArtifact: materializeAndroid },
      },
      ownsDevice: () => true,
      bindDeployment: async () => ({
        deployApp,
        deployMaterializedApp,
        sendPushNotification,
        materializeAppSource: device.platform === 'apple' ? materializeApple : materializeAndroid,
        uninstallApp: async () => ({ wasInstalled: false as const }),
      }),
    };
    const facts = limrunAppDeploymentFacts(options, device);
    const operations = createLimrunAppDeploymentOperations(
      options,
      device,
      new AbortController().signal,
    );

    for (const fact of [facts.deployApp, facts.materializeAppSource, facts.deployMaterializedApp]) {
      expect(fact).toEqual({ available: true });
    }
    expect(facts.sendPushNotification).toEqual({ available: true });
    await operations.sendPushNotification?.({
      appId: 'com.example.app',
      payload: device.platform === 'apple' ? { aps: { alert: 'hello' } } : { extras: { a: 1 } },
    });
    expect(sendPushNotification).toHaveBeenCalledOnce();
    await operations.deployApp?.({
      app: 'com.example.app',
      appPath: '/tmp/app',
      replaceExisting: false,
    });
    const artifact = await operations.materializeAppSource?.({
      source: { kind: 'path', path: '/tmp/app' },
    });
    await operations.deployMaterializedApp?.({ artifact: artifact! });
    expect(deployApp).toHaveBeenCalledOnce();
    expect(deployMaterializedApp).toHaveBeenCalledOnce();
    expect(materializeApple).toHaveBeenCalledTimes(device.platform === 'apple' ? 1 : 0);
    expect(materializeAndroid).toHaveBeenCalledTimes(device.platform === 'android' ? 1 : 0);
  },
);

test.each([
  [
    'deployApp',
    (operations: ReturnType<typeof createLimrunAppDeploymentOperations>) =>
      operations.deployApp?.({
        app: 'com.example.app',
        appPath: '/tmp/app',
        replaceExisting: false,
      }),
  ],
  [
    'deployMaterializedApp',
    (operations: ReturnType<typeof createLimrunAppDeploymentOperations>) =>
      operations.deployMaterializedApp?.({
        artifact: { installablePath: '/tmp/app.apk', cleanup: async () => {} },
      }),
  ],
] as const)(
  'aborts an in-flight Limrun %s callback with the binding signal',
  async (_name, invoke) => {
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const abortReason = new Error('request cancelled during Limrun deployment');
    const deployApp = vi.fn(async (_device, _input, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      markStarted();
      return await rejectWhenAborted(signal);
    });
    const deployMaterializedApp = vi.fn(async (_device, _input, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      markStarted();
      return await rejectWhenAborted(signal);
    });
    const operations = createLimrunAppDeploymentOperations(
      {
        host: unusedLimrunRuntimeHost(),
        ownsDevice: () => true,
        bindDeployment: async (_device, signal) => ({
          uninstallApp: async () => ({ wasInstalled: false as const }),
          materializeAppSource: async () => ({
            installablePath: '/tmp/app',
            cleanup: async () => {},
          }),
          deployApp: (input) => deployApp(_device, input, signal),
          deployMaterializedApp: (input) => deployMaterializedApp(_device, input, signal),
        }),
      },
      limrunIosDevice,
      controller.signal,
    );

    const pending = invoke(operations);
    await started;
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
  },
);

test('an admitted Limrun push fails typed when the bound deployment has no push operation', async () => {
  const operations = createLimrunAppDeploymentOperations(
    {
      host: unusedLimrunRuntimeHost(),
      ownsDevice: () => true,
      bindDeployment: async () => ({
        deployApp: async () => ({ packageName: 'com.example.app' }),
        materializeAppSource: async () => ({
          installablePath: '/tmp/app.apk',
          cleanup: async () => {},
        }),
        deployMaterializedApp: async () => ({ packageName: 'com.example.app' }),
        uninstallApp: async () => ({ wasInstalled: false as const }),
      }),
    },
    androidDevice,
    new AbortController().signal,
  );
  await expect(
    operations.sendPushNotification!({ appId: 'com.example.app', payload: {} }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: 'Limrun push operation is unavailable',
  });
});

async function rejectWhenAborted(signal: AbortSignal | undefined): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    if (!signal) {
      reject(new Error('provider deployment callback was not given the binding signal'));
      return;
    }
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
