import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('./android-system-dialog.ts', () => ({
  ensureAndroidBlockingSystemDialogReady: vi.fn(async () => ({ status: 'clear' })),
}));

import { daemonPlatformServicesFixture } from '../__tests__/support/platform-services-fixture.ts';
import { makeAndroidSession } from '../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../__tests__/support/store-factory.ts';
import { fakeCreateCommandSurface } from '../__tests__/support/command-surface-fake.ts';
import { selectorCaptureFixture } from '../__tests__/support/selector-capture-fixture.ts';
import { ensureAndroidBlockingSystemDialogReady } from './android-system-dialog.ts';
import { dispatchGenericCommand } from './request-generic-dispatch.ts';

const guard = vi.mocked(ensureAndroidBlockingSystemDialogReady);

beforeEach(() => {
  guard.mockClear();
});

/** One `lock-screen` request on a local Android session. */
async function dispatchLockScreen(action: string) {
  const sessionStore = makeSessionStore();
  const session = makeAndroidSession('lock-screen-dispatch');
  const ref = sessionStore.publish(session.name, session);
  return await dispatchGenericCommand({
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: session.name, command: 'lock-screen', positionals: [action] },
    ref,
    sessionName: session.name,
    logPath: '',
    sessionStore,
    contextFromFlags: () => ({}) as never,
    executePlatformCommand: async () => ({ action: 'lock-screen', state: 'unlocked' }),
    ...selectorCaptureFixture({
      capture: { available: false, reason: 'unsupported-platform-leaf' },
      withoutActiveApp: { available: false, reason: 'unsupported-platform-leaf' },
    }),
  });
}

// A status read must not change the device, so the Android dialog guard may not tap Close app first.
test('lock-screen status runs no Android dialog recovery', async () => {
  const response = await dispatchLockScreen('status');
  expect(response.ok).toBe(true);
  expect(guard).not.toHaveBeenCalled();
});

test('lock-screen lock keeps the Android dialog guard', async () => {
  const response = await dispatchLockScreen('lock');
  expect(response.ok).toBe(true);
  expect(guard).toHaveBeenCalledTimes(2);
});
