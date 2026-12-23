import { expect, expectTypeOf, test, vi } from 'vitest';
import type { CommandFlags } from '@agent-device/contracts/command';
import type { InteractionRuntimeInput } from '../../../../core/interaction/internal/types.ts';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { captureAndStoreSnapshot } from '../../../../__tests__/support/command-surface-override-fake.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';
import { makeSessionStore } from '../../../../__tests__/support/store-factory.ts';
import { getRuntimeBindings } from '../../../__tests__/interaction-get-runtime-fixture.ts';
import { contextFromFlags, makeAndroidSession } from './interaction-touch-fixtures.ts';
import { createInteractionRuntimeForRoute } from '../interaction-runtime.ts';

test('interaction runtime accepts only explicit request capabilities', () => {
  expectTypeOf<InteractionRuntimeInput>()
    .toHaveProperty('requestId')
    .toEqualTypeOf<string | undefined>();
  expectTypeOf<InteractionRuntimeInput>()
    .toHaveProperty('flags')
    .toEqualTypeOf<CommandFlags | undefined>();
  expectTypeOf<InteractionRuntimeInput>().not.toHaveProperty('req');
  expectTypeOf<InteractionRuntimeInput>().not.toHaveProperty('command');
});

test('only the current request’s fresh stored Android traversal can seed motion admission', async () => {
  const sessionName = 'motion-admission';
  const sessionStore = makeSessionStore();
  const ref = sessionStore.publish(sessionName, makeAndroidSession(sessionName));
  const createCommandSurface = vi.fn(fakeCreateCommandSurface);
  const fresh: SnapshotState = {
    nodes: [],
    createdAt: 1000,
    backend: 'android',
    producer: 'android-uiautomator',
    freshTraversal: true,
  };
  let snapshot = fresh;
  await createInteractionRuntimeForRoute({
    createCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['Continue'],
      flags: {},
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: async () => snapshot,
    consumedCapture: {},
    ...getRuntimeBindings(),
  });
  const config = createCommandSurface.mock.calls[0]![0];
  const readTraversalTime = config.backend.currentAndroidTraversalTime!;
  expect(readTraversalTime(fresh)).toBeUndefined();

  await captureAndStoreSnapshot(config, { session: sessionName });
  expect(readTraversalTime(fresh)).toBe(1000);
  expect(readTraversalTime({ nodes: [...fresh.nodes] })).toBeUndefined();

  sessionStore.requireCurrent(ref).snapshot = { ...fresh, createdAt: 1100 };
  expect(readTraversalTime(fresh)).toBeUndefined();

  snapshot = { ...fresh, freshTraversal: undefined };
  await captureAndStoreSnapshot(config, { session: sessionName });
  expect(readTraversalTime(snapshot)).toBeUndefined();
});
