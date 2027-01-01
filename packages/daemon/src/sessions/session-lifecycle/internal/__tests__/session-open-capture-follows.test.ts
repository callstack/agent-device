import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ApplicationLifecycleRuntimeOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import { openApplicationRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import { mockBindDeviceRuntime } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import { lifecycleOperationsSpy } from '../../../../__tests__/support/lifecycle-operations-spy.ts';
import { SessionCoordinator } from '../../../../core/session-store.ts';
import { completeOpenCommand } from '../session-open-execution.ts';
import { makeAndroidEmulator, makeSessionStore } from './session-open-runtime.fixtures.ts';

const ATTEMPT = { borrowedAttemptParent: { borrowedAttemptParent: true } } as const;

test.each([
  { open: 'a default open', flags: {}, borrowed: {}, expected: true },
  { open: 'a --no-snapshot open', flags: { snapshot: false }, borrowed: {}, expected: false },
  // Its rollback may not stop a host on the device that its parent session still holds.
  { open: "a test attempt on its parent's device", flags: {}, borrowed: ATTEMPT, expected: false },
])('$open tells the lifecycle whether its capture follows', async (params) => {
  const store = makeSessionStore();
  const device = makeAndroidEmulator();
  const openApplication = vi.fn<ApplicationLifecycleRuntimeOperations['openApplication']>(
    async () => ({ timing: {} }),
  );
  const { loader } = lifecycleOperationsSpy({ openApplication });

  const req = {
    token: 't',
    command: 'open',
    session: 'capture-follows',
    positionals: ['com.example.app'],
    flags: params.flags,
  };

  const opened = await completeOpenCommand({
    req: {
      ...req,
      internal: { openSlot: new SessionCoordinator(store).reserve(req, req.session) },
    },
    sessionName: 'capture-follows',
    sessionStore: store,
    logPath: path.join(store.host.cwd, 'daemon.log'),
    device,
    openTarget: 'com.example.app',
    openPositionals: ['com.example.app'],
    surface: 'app',
    runtimeHints: undefined,
    lifecycle: await mockBindDeviceRuntime(device, openApplicationRuntimeUse, undefined, loader),
    ...params.borrowed,
  });

  expect(opened.type).toBe('opened');
  expect(openApplication).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ captureFollows: params.expected }),
  );
});
