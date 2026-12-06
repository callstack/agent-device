import { expect, test } from 'vitest';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { makeIosSession } from '../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { touchCreateCommandSurface } from '../../../__tests__/support/touch-command-surface-fake.ts';
import { handleInteractionCommands } from '../index.ts';
import { gestureRuntimeBindingsFixture } from './__tests__/gesture-runtime-bindings.fixtures.ts';

const reversal = {
  kind: 'path',
  durationMs: 1000,
  samples: [
    { offsetMs: 0, point: { x: 100, y: 160 } },
    { offsetMs: 400, point: { x: 100, y: 300 } },
    { offsetMs: 800, point: { x: 100, y: 160 } },
    { offsetMs: 1000, point: { x: 100, y: 160 } },
  ],
};

/** Plans and performs a coordinate gesture through the daemon's bound backend, as the runtime does. */
function executingSurface(sessionName: string): CreateDaemonCommandSurface {
  return async (config) => {
    const surface = await touchCreateCommandSurface(config);
    return {
      ...surface,
      interactions: {
        ...surface.interactions,
        gesture: async (options) => {
          if ('intent' in options.gesture && options.gesture.intent === 'path') {
            const context = { session: sessionName };
            const viewport = await config.backend.resolveGestureViewport!(context);
            if (!viewport) throw new Error('expected a gesture viewport');
            const plan = buildGesturePlan(options.gesture, viewport, 'ios');
            await config.backend.performGesture!(context, plan);
          }
          return await surface.interactions.gesture(options);
        },
      },
    };
  };
}

async function runPath(input: Record<string, unknown>, gestures = gestureRuntimeBindingsFixture()) {
  const sessionName = 'gesture-path';
  const sessionStore = makeSessionStore();
  const session = makeIosSession(sessionName, { appBundleId: 'com.example.app' });
  sessionStore.publish(sessionName, session);
  const response = await handleInteractionCommands({
    createCommandSurface: executingSurface(sessionName),
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'gesture',
      positionals: [],
      flags: {},
      input,
    },
    sessionName,
    sessionStore,
    captureSnapshotForSession: async ({ session: s }) => s.snapshot!,
    contextFromFlags: () => ({}),
    inspectFacts: gestures.inspectFacts,
    bindDevice: gestures.bindDevice,
  });
  return { response, session, gestures };
}

test('a path dispatches every authored sample through the target-authored-drag tier', async () => {
  const { response, gestures } = await runPath(reversal);

  expect(response).toMatchObject({ ok: true });
  expect(gestures.performGesturePlan).not.toHaveBeenCalled();
  expect(gestures.performTargetAuthoredDrag).toHaveBeenCalledOnce();
  const { plan } = gestures.performTargetAuthoredDrag.mock.calls[0]![0];
  expect(plan).toMatchObject({
    topology: 'single',
    executionProfile: 'timed-pan',
    durationMs: 1000,
  });
  expect(plan.pointers[0]?.samples).toEqual(reversal.samples);
  expect(gestures.gestureViewport.mock.calls[0]?.[0].scope).toBe('including-keyboard');
});

test('a backend without the target-authored-drag tier refuses a path before dispatch', async () => {
  const gestures = gestureRuntimeBindingsFixture({ unavailable: ['performTargetAuthoredDrag'] });
  const { response } = await runPath(reversal, gestures);

  expect(response?.ok).toBe(false);
  if (response && !response.ok) expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
  expect(gestures.performGesturePlan).not.toHaveBeenCalled();
});

test('a recorded path keeps every sample for replay', async () => {
  const { session } = await runPath(reversal);

  const [kind, payload] = session.actions[0]?.positionals ?? [];
  expect(kind).toBe('path');
  expect(JSON.parse(payload!)).toEqual({
    durationMs: reversal.durationMs,
    samples: reversal.samples,
  });
});
