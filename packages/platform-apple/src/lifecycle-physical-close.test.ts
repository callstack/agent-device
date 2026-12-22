import { expect, test, vi } from 'vitest';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { AppError } from '@agent-device/kernel/errors';

const runner = vi.hoisted(() => ({ readRunnerSessionLiveness: vi.fn() }));
vi.mock('./core/runner-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./core/runner-client.ts')>()),
  ...runner,
}));

import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import { device } from './lifecycle.fixtures.ts';

test('close stops a physical Apple runner before the platform close and skips the close when the stop fails', async () => {
  const signal = new AbortController().signal;
  const events: string[] = [];
  const preCloseError = new AppError('RUNNER_UNAVAILABLE', 'runner stop failed', {
    reason: 'runner_stop_failed',
  });
  const interactor = {
    close: vi.fn(async () => {
      events.push('close');
    }),
  } as unknown as Interactor;
  const baseHost = platformRuntimeHostFixture();
  const stopRunnerSession = vi.fn(async () => {
    events.push('stop');
    throw preCloseError;
  });
  const host = {
    ...baseHost,
    localInteractors: { resolve: async () => interactor },
    appleApplications: { ...baseHost.appleApplications, stopRunnerSession },
  } as unknown as PlatformRuntimeHost;
  const lifecycle = bindAppleApplicationLifecycle({ host, device, signal });

  await expect(
    lifecycle.closeApplication({
      positionals: ['com.example.app'],
      surface: 'app',
      execution: {},
    }),
  ).rejects.toBe(preCloseError);

  expect(events).toEqual(['stop']);
  expect(stopRunnerSession).toHaveBeenCalledWith(device.id);
  expect(interactor.close).not.toHaveBeenCalled();
});

test('close --shutdown is ignored for a physical Apple device', async () => {
  const signal = new AbortController().signal;
  const baseHost = platformRuntimeHostFixture();
  const shutdownTarget = vi.fn(async () => ({
    success: true,
    exitCode: 0,
    stdout: '',
    stderr: '',
  }));
  const host = {
    ...baseHost,
    deviceShutdown: { ...baseHost.deviceShutdown, apple: { shutdownTarget } },
  } as unknown as PlatformRuntimeHost;
  const lifecycle = bindAppleApplicationLifecycle({ host, device, signal });

  const result = await lifecycle.finalizeApplicationClose({
    surface: 'app',
    retainRunner: false,
    stateDir: '/tmp',
    shutdownTarget: true,
  });

  expect(shutdownTarget).not.toHaveBeenCalled();
  expect(result).toEqual({});
});

/** An XCTest-backed phone: its only way to terminate an app is a runner, which a command starts. */
function xctestPhone(params: { runnerLive: boolean; closeError?: Error; stopError?: Error }) {
  const events: string[] = [];
  let runnerLive = params.runnerLive;
  runner.readRunnerSessionLiveness.mockImplementation(() =>
    runnerLive ? { sessionId: 'runner-1', liveness: 'ready' } : null,
  );
  const interactorFor = (context: RunnerContext) =>
    ({
      close: async (app: string) => {
        if (!runnerLive) events.push('start-runner');
        runnerLive = true;
        events.push(`terminate:${app}:${context.expectedRunnerSessionId}`);
        if (params.closeError) throw params.closeError;
      },
    }) as unknown as Interactor;
  const baseHost = platformRuntimeHostFixture();
  const host = {
    ...baseHost,
    localInteractors: {
      resolve: async (_device: unknown, context: RunnerContext) => interactorFor(context),
    },
    appleApplications: {
      ...baseHost.appleApplications,
      stopRunnerSession: async () => {
        runnerLive = false;
        events.push('stop-runner');
        if (params.stopError) throw params.stopError;
      },
    },
  } as unknown as PlatformRuntimeHost;
  const lifecycle = bindAppleApplicationLifecycle({
    host,
    device: { ...device, iosPhysicalDeviceBackend: 'xctest' },
    signal: new AbortController().signal,
  });
  const close = async (options: { ensureReady?: boolean } = {}) =>
    await lifecycle.closeApplication({
      positionals: ['com.example.app'],
      surface: 'app',
      execution: {},
      ...options,
    });
  return { events, close, isRunnerLive: () => runnerLive };
}

test('close on an XCTest-backed phone terminates the app through the live runner, then stops it', async () => {
  const phone = xctestPhone({ runnerLive: true });

  await phone.close();

  expect(phone.events).toEqual(['terminate:com.example.app:runner-1', 'stop-runner']);
  expect(phone.isRunnerLive()).toBe(false);
});

test('close on an XCTest-backed phone stops the runner and reports the terminate failure', async () => {
  const closeError = new AppError('COMMAND_FAILED', 'terminate failed');
  const phone = xctestPhone({
    runnerLive: true,
    closeError,
    stopError: new Error('runner stop failed'),
  });

  await expect(phone.close()).rejects.toBe(closeError);

  expect(phone.events).toEqual(['terminate:com.example.app:runner-1', 'stop-runner']);
});

test('close on an XCTest-backed phone reports a runner stop failure', async () => {
  const stopError = new Error('runner stop failed');
  const phone = xctestPhone({ runnerLive: true, stopError });

  await expect(phone.close()).rejects.toBe(stopError);
});

test('a session close on an XCTest-backed phone completes when its runner is already gone', async () => {
  const phone = xctestPhone({ runnerLive: false });

  await phone.close();

  expect(phone.events).toEqual(['stop-runner']);
  expect(phone.isRunnerLive()).toBe(false);
});

test('a sessionless close on an XCTest-backed phone refuses instead of starting a runner', async () => {
  const phone = xctestPhone({ runnerLive: false });

  await expect(phone.close({ ensureReady: true })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { hint: expect.stringContaining('open com.example.app') },
  });

  expect(phone.events).toEqual(['stop-runner']);
  expect(phone.isRunnerLive()).toBe(false);
});
