import { expect, test, vi } from 'vitest';
import type { Interactor, PressPointOptions } from '@agent-device/contracts/interactor-types';
import { bindAppleApplicationLifecycle } from '../lifecycle.ts';
import { createAppleInteractor } from '../interactor.ts';
import { bindAppleSnapshotRuntime } from '../runtime-snapshot.ts';
import { platformRuntimeHostFixture } from '../runtime.fixtures.ts';
import type { AppleSnapshotRoute } from '../snapshot-route.ts';
import {
  device as iosDevice,
  openInput,
  simulator as iosSimulator,
} from '../lifecycle.fixtures.ts';
import {
  recordingRunnerProvider,
  singlePointerPanPlan,
  type RecordedRunnerCall,
} from './recording-runner-provider.ts';

const PRESS: Omit<PressPointOptions, 'surface'> = {
  button: 'primary',
  count: 2,
  intervalMs: 0,
  holdMs: 0,
  jitterPx: 0,
  doubleTap: false,
};

test.each([
  ['simulator', iosSimulator, 'springboard'],
  ['simulator', iosSimulator, 'frontmost-app'],
  ['device', iosDevice, 'springboard'],
  ['device', iosDevice, 'frontmost-app'],
] as const)(
  'openApplication on iOS %s --surface %s opens device without launching or closing an app',
  async (_kind, device, surface) => {
    const [open, openDevice, close] = [vi.fn(), vi.fn(), vi.fn()];
    const lifecycle = bindAppleApplicationLifecycle({
      device,
      signal: new AbortController().signal,
      host: {
        ...platformRuntimeHostFixture(),
        localInteractors: {
          resolve: async () => ({ open, openDevice, close }) as unknown as Interactor,
        },
      },
    });
    const outcome = await lifecycle.openApplication({
      ...openInput(),
      target: undefined,
      positionals: [],
      appBundleId: undefined,
      relaunch: false,
      surface,
    });
    expect(openDevice).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(outcome.appBundleId).toBeUndefined();
  },
);

test.each(['springboard', 'frontmost-app'] as const)(
  'bindAppleSnapshotRuntime bypasses bridge and interactor forwards surface=%s on iOS runner wire',
  async (surface) => {
    const routeCapture = vi.fn();
    const snapshot = vi.fn(async () => ({
      nodes: [],
      truncated: false,
      backend: 'xctest' as const,
      producer: 'apple-runner' as const,
    }));
    const runtime = bindAppleSnapshotRuntime(
      {
        ...platformRuntimeHostFixture(),
        localInteractors: { resolve: async () => ({ snapshot }) as unknown as Interactor },
      },
      { device: iosSimulator, signal: new AbortController().signal, appBackend: 'xctest' },
      { capture: routeCapture } as unknown as AppleSnapshotRoute,
    );
    await runtime.captureSnapshot({ options: { surface } });
    expect(routeCapture).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ surface }));

    const calls: RecordedRunnerCall[] = [];
    const interactor = createAppleInteractor(
      iosSimulator,
      { surface },
      { env: {}, cwd: process.cwd() },
      recordingRunnerProvider(calls, {
        sequence: { completedSteps: 2, sequenceResults: [{ ok: true }, { ok: true }] },
        readText: { text: 'Widget' },
        findText: { found: true },
        alert: { title: 'Sheet', buttons: ['Cancel'] },
      }),
    );
    await interactor.snapshot({ surface });
    await interactor.tap(120, 240);
    await interactor.pressPoint?.({ x: 80, y: 160 }, { ...PRESS, surface });
    await interactor.longPress(40, 80, 500);
    await interactor.scroll('down', { amount: 0.4 });
    await interactor.type('hello');
    await interactor.readTextAtPoint?.({ x: 10, y: 20 }, { surface });
    await interactor.findText?.('Widget');
    await interactor.performGesture?.(singlePointerPanPlan());
    await interactor.readAlert?.({ surface });
    expect(calls.map((c) => c.command.command)).toEqual([
      'snapshot',
      'tap',
      'sequence',
      'longPress',
      'scroll',
      'type',
      'readText',
      'findText',
      'gesture',
      'alert',
    ]);
    for (const call of calls) {
      expect(call.command.surface).toBe(surface);
      expect(call.command.appBundleId).toBeUndefined();
    }
  },
);

test('createAppleInteractor omits surface on the wire for default iOS app sessions', async () => {
  const calls: RecordedRunnerCall[] = [];
  const interactor = createAppleInteractor(
    iosSimulator,
    { appBundleId: 'com.example.app', surface: 'app' },
    { env: {}, cwd: process.cwd() },
    recordingRunnerProvider(calls),
  );
  await interactor.snapshot({ appBundleId: 'com.example.app', surface: 'app' });
  await interactor.tap(100, 200);
  expect(calls).toHaveLength(2);
  for (const call of calls) expect('surface' in call.command).toBe(false);
});
