import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { IOS_DEVICE as SHARED_IOS_DEVICE } from '../../__tests__/device-fixtures.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import type { ExecResult } from '@agent-device/host-kit/command';
import { createAppleInteractor } from '../../interactor.ts';
import { closeIosApp, openIosApp } from '../app-launch.ts';
import { listIosApps } from '../app-resolution.ts';
import { resolveIosPhysicalDeviceControl } from '../physical-device-control.ts';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';

const IOS_DEVICE: DeviceInfo = {
  ...SHARED_IOS_DEVICE,
  id: 'legacy-ios-device',
  name: 'Legacy iPhone',
};

const XCTEST_IOS_DEVICE: DeviceInfo = {
  ...IOS_DEVICE,
  iosPhysicalDeviceBackend: 'xctest',
};

test('physical-device backend defaults to CoreDevice and honors discovery evidence', () => {
  assert.equal(resolveIosPhysicalDeviceControl(IOS_DEVICE).backend, 'coredevice');
  assert.equal(resolveIosPhysicalDeviceControl(XCTEST_IOS_DEVICE).backend, 'xctest');
});

test('XCTest readiness uses xcdevice instead of devicectl', async () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];

  await withAppleToolProvider(
    createLocalAppleToolProvider({
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    }),
    async () =>
      await resolveIosPhysicalDeviceControl(XCTEST_IOS_DEVICE).ensureReady(XCTEST_IOS_DEVICE),
  );

  assert.deepEqual(calls, [
    {
      cmd: 'xcrun',
      args: ['xcdevice', 'wait', '--both', '--timeout=15', XCTEST_IOS_DEVICE.id],
    },
  ]);
  // An XCTest-backed device has no CoreDevice tunnel, and the route resolver
  // never asks it for one: it returns a usbmux route before reaching this.
  await assert.rejects(
    async () =>
      await resolveIosPhysicalDeviceControl(XCTEST_IOS_DEVICE).resolveTunnel(XCTEST_IOS_DEVICE),
    (error: unknown) => {
      assert.equal((error as AppError).code, 'UNSUPPORTED_OPERATION');
      return true;
    },
  );
});

test('every XCTest readiness refusal keeps its facts and discloses that nothing was dispatched', async () => {
  const refuse = async (runCommand: () => Promise<ExecResult>): Promise<AppError> => {
    const failure = await withAppleToolProvider(
      createLocalAppleToolProvider({ runCommand }),
      async () =>
        await resolveIosPhysicalDeviceControl(XCTEST_IOS_DEVICE)
          .ensureReady(XCTEST_IOS_DEVICE)
          .catch((error: unknown) => error),
    );
    assert.ok(failure instanceof AppError);
    assert.equal(failure.code, 'COMMAND_FAILED');
    assert.equal(failure.details?.dispatched, 'no');
    return failure;
  };

  const exited = await refuse(async () => ({ exitCode: 1, stdout: '', stderr: 'not found' }));
  assert.match(exited.message, /not ready for XCTest automation/);
  assert.equal(exited.details?.backend, 'xctest');

  const timedOut = await refuse(async () => {
    throw new AppError('COMMAND_FAILED', 'xcrun timed out after 18000ms', { timeoutMs: 18_000 });
  });
  assert.equal(timedOut.message, 'xcrun timed out after 18000ms');
  assert.equal(timedOut.details?.timeoutMs, 18_000);

  const canceled = await refuse(async () => {
    throw createRequestCanceledError();
  });
  assert.equal(isRequestCanceledError(canceled), true);

  const cause = new Error('spawn failed');
  const unspawned = await refuse(async () => {
    throw cause;
  });
  assert.equal(unspawned.cause, cause);
});

test('app lifecycle uses runner commands for an xctrace-only physical device', async () => {
  const commands: unknown[] = [];

  await withAppleRunnerProvider(
    async (_device, command) => {
      commands.push(command);
      return { message: 'app activated' };
    },
    { deviceId: XCTEST_IOS_DEVICE.id },
    async () => {
      await openIosApp(XCTEST_IOS_DEVICE, 'com.example.app', {
        appBundleId: 'com.example.app',
      });
      await closeIosApp(XCTEST_IOS_DEVICE, 'com.example.app', undefined, process.env);
    },
  );

  assert.equal(commands.length, 2);
  assert.deepEqual(
    commands.map((command) => {
      const { commandId: _commandId, ...rest } = command as Record<string, unknown>;
      return rest;
    }),
    [
      { command: 'activate', appBundleId: 'com.example.app' },
      { command: 'terminate', appBundleId: 'com.example.app' },
    ],
  );
});

test('default interactor screenshots stay in-band without invoking devicectl', async () => {
  const outPath = path.join(await mkdtempForTest('agent-device-xctest-screenshot-'), 'screen.png');
  const toolCalls: string[][] = [];
  try {
    const facts = await withAppleToolProvider(
      createLocalAppleToolProvider({
        runCommand: async (_cmd, args) => {
          toolCalls.push(args);
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
      async () =>
        await withAppleRunnerProvider(
          async (_device, command) => {
            assert.equal(command.inlineScreenshot, true);
            return { imageBase64: Buffer.from('png-bytes').toString('base64') };
          },
          { deviceId: XCTEST_IOS_DEVICE.id },
          async () =>
            await createAppleInteractor(
              XCTEST_IOS_DEVICE,
              {
                appBundleId: 'com.example.app',
              },
              { env: process.env, cwd: process.cwd() },
            ).screenshot(outPath),
        ),
    );

    assert.deepEqual(facts, { iosPhysicalCaptureBackend: 'xctest' });
    assert.equal(await fs.readFile(outPath, 'utf8'), 'png-bytes');
    assert.equal(
      toolCalls.some((args) => args[0] === 'devicectl'),
      false,
    );
  } finally {
    await fs.rm(path.dirname(outPath), { recursive: true, force: true });
  }
});

test('CoreDevice-only app inventory fails with targeted XCTest guidance', async () => {
  await assert.rejects(
    () => listIosApps(XCTEST_IOS_DEVICE, 'all'),
    /App inventory is unavailable on this XCTest-backed physical iOS device/,
  );
});

for (const fallback of [false, true]) {
  test(`physical interactor reports the actual screenshot backend after fallback=${fallback}`, async () => {
    const outPath = path.join(await mkdtempForTest('agent-device-capture-backend-'), 'screen.png');
    let runnerCalls = 0;
    const facts = await withAppleToolProvider(
      createLocalAppleToolProvider({
        runCommand: async (_cmd, args) => {
          assert.deepEqual(args.slice(0, 4), ['devicectl', 'device', 'capture', 'screenshot']);
          if (fallback)
            return { exitCode: 1, stdout: '', stderr: "error: Unknown option '--device'" };
          await fs.writeFile(outPath, 'coredevice-png');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
      async () =>
        await withAppleRunnerProvider(
          async () => {
            runnerCalls += 1;
            return { imageBase64: Buffer.from('runner-png').toString('base64') };
          },
          { deviceId: IOS_DEVICE.id },
          async () =>
            await createAppleInteractor(
              IOS_DEVICE,
              {},
              {
                env: process.env,
                cwd: process.cwd(),
              },
            ).screenshot(outPath),
        ),
    );
    assert.deepEqual(facts, { iosPhysicalCaptureBackend: fallback ? 'xctest' : 'coredevice' });
    assert.equal(runnerCalls, fallback ? 1 : 0);
    assert.equal(await fs.readFile(outPath, 'utf8'), fallback ? 'runner-png' : 'coredevice-png');
  });
}
