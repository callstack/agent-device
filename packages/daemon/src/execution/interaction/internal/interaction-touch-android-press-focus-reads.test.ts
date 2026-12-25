import { beforeEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { attachRefs } from '@agent-device/kernel/snapshot';
import type {
  AndroidObservationAdapter,
  AndroidObservationHost,
} from '@agent-device/contracts/android-observation';
import { createAndroidObservationAdapter } from '@agent-device/platform-android';
import { withAndroidObservationHelper } from '@agent-device/platform-android/snapshot-capture-fixtures';
import {
  clearRequestCanceled,
  markRequestCanceled,
  registerRequestAbort,
  withRequestDeadline,
} from '@agent-device/host-kit/request';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { makeAnrDialogObservation } from '../../../__tests__/support/android-anr-observation.ts';
import { touchCreateCommandSurface } from '../../../__tests__/support/touch-command-surface-fake.ts';
import {
  getRuntimeBindings,
  mockTapPoint,
  resetGetRuntimeFixture,
} from '../../__tests__/interaction-get-runtime-fixture.ts';
import { contextFromFlags, makeAndroidSession } from './__tests__/interaction-touch-fixtures.ts';
import { handleInteractionCommands } from '../index.ts';

const APP = 'com.example.app';
const LAUNCHER = 'com.google.android.apps.nexuslauncher';
const PERMISSION = 'com.google.android.permissioncontroller';

type Phase = 'pre' | 'post';
type FocusReads = Record<Phase, number>;

let dispatched = false;

beforeEach(() => {
  resetGetRuntimeFixture();
  dispatched = false;
  mockTapPoint.mockImplementation(async () => {
    dispatched = true;
    return { pressed: true };
  });
});

function currentPhase(): Phase {
  return dispatched ? 'post' : 'pre';
}

function focusDump(packageName: string): string {
  return `  mCurrentFocus=Window{a1b2c3 u0 ${packageName}/${packageName}.MainActivity}`;
}

/** The production adapter with no live helper: every focus read is a `dumpsys` spawn. */
function dumpsOnlyObservation(afterDispatch: string): {
  observation: AndroidObservationAdapter;
  dumps: FocusReads;
} {
  const dumps: FocusReads = { pre: 0, post: 0 };
  const runAdb: AndroidObservationHost['runAdb'] = async (_device, args) => {
    if (!args.includes('dumpsys')) return { exitCode: 0, stdout: '', stderr: '' };
    dumps[currentPhase()] += 1;
    return { exitCode: 0, stdout: dispatched ? afterDispatch : focusDump(APP), stderr: '' };
  };
  const observation = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: async () => [],
    openApp: async () => undefined,
  });
  return { observation, dumps };
}

/**
 * An adapter whose blocking-dialog and app-focus reads each answer from focus alone, as the
 * production adapter does with a live helper: one helper `focus` request per read
 * (packages/platform-android/src/observation.test.ts proves that mapping). Counts adapter reads.
 */
function focusAnswerObservation(afterDispatch: string): {
  observation: AndroidObservationAdapter;
  focusReads: FocusReads;
} {
  const focusReads: FocusReads = { pre: 0, post: 0 };
  const focusedPackage = () => {
    focusReads[currentPhase()] += 1;
    return dispatched ? afterDispatch : APP;
  };
  const observation: AndroidObservationAdapter = {
    ...createAndroidObservationAdapter({
      runAdb: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      readSnapshotNodes: async () => [],
      openApp: async () => undefined,
    }),
    readBlockingDialog: async () => ({ status: 'clear', focusedPackage: focusedPackage() }),
    readAppFocus: async (_device, appBundleId) => focusedPackage() === appBundleId,
    readAppState: async () => ({ package: dispatched ? afterDispatch : APP }),
  };
  return { observation, focusReads };
}

async function pressInApp(observation: AndroidObservationAdapter, requestId?: string) {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-press-focus-reads';
  const session = makeAndroidSession(sessionName);
  session.appBundleId = APP;
  session.snapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 16, y: 40, width: 120, height: 48 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android',
  };
  sessionStore.publish(sessionName, session);
  return await handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e1'],
      flags: {},
      ...(requestId ? { meta: { requestId } } : {}),
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
    androidObservation: observation,
  });
}

test('a press that keeps the app focused reads one window dump before and two after', async () => {
  const { observation, dumps } = dumpsOnlyObservation(focusDump(APP));

  const response = await pressInApp(observation);

  expect(response).toMatchObject({ ok: true });
  expect(response?.ok && response.data?.warning).toBeFalsy();
  expect(mockTapPoint).toHaveBeenCalledTimes(1);
  expect(dumps).toEqual({ pre: 1, post: 2 });
});

test('a press that keeps the app focused makes one shared helper read and one foreground check after dispatch', async () => {
  const { observation, focusReads } = focusAnswerObservation(APP);

  const readAppState = vi.fn(observation.readAppState);
  const response = await pressInApp({ ...observation, readAppState });

  expect(response).toMatchObject({ ok: true });
  expect(mockTapPoint).toHaveBeenCalledTimes(1);
  expect(readAppState).toHaveBeenCalledTimes(1);
  expect(focusReads).toEqual({ pre: 1, post: 1 });
});

test('a failed helper display read still detects Settings through adb without replaying the press', async () => {
  const settings = 'com.android.settings';
  const device = makeAndroidSession('android-press-focus-reads').device;
  const dumps: string[] = [];
  const observation = createAndroidObservationAdapter({
    runAdb: async (_device, args) => {
      dumps.push(args.join(' '));
      return {
        exitCode: 0,
        stdout: args.includes('displays') ? focusDump(settings) : '',
        stderr: '',
      };
    },
    readSnapshotNodes: async () => [],
    openApp: async () => undefined,
  });
  await withAndroidObservationHelper(
    device,
    APP,
    () => ({ ok: 'false', errorType: 'java.io.IOException' }),
    async (requests) => {
      await expect(pressInApp(observation)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: { expectedPackage: APP, foregroundPackage: settings },
      });
      expect(requests.map((request) => request.split(' ')[0])).toEqual([
        'snapshot-immediate',
        'focus',
        'focus',
        'window-displays',
      ]);
      expect(dumps).toEqual(['shell dumpsys window windows', 'shell dumpsys window displays']);
      expect(mockTapPoint).toHaveBeenCalledTimes(1);
    },
  );
});

test('a switch to Settings after the shared sample refuses the press without replaying it', async () => {
  const settings = 'com.android.settings';
  const { observation, focusReads } = focusAnswerObservation(APP);
  let owner = APP;
  const readBlockingDialog: AndroidObservationAdapter['readBlockingDialog'] = async (device) => {
    const sample = await observation.readBlockingDialog(device);
    if (dispatched) owner = settings;
    return sample;
  };
  const readAppState = vi.fn(async () => ({ package: owner }));

  await expect(
    pressInApp({ ...observation, readBlockingDialog, readAppState }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { expectedPackage: APP, foregroundPackage: settings },
  });
  expect(readAppState).toHaveBeenCalledTimes(1);
  expect(focusReads).toEqual({ pre: 1, post: 1 });
  expect(mockTapPoint).toHaveBeenCalledTimes(1);
});

test.each([0, 50])(
  'a shared read taking %i ms adds no wait to a 50 ms press budget',
  async (elapsed) => {
    vi.useFakeTimers();
    try {
      const requestId = 'android-press-deadline';
      const { observation } = focusAnswerObservation(APP);
      const readAppState = vi.fn(observation.readAppState);
      const readBlockingDialog: AndroidObservationAdapter['readBlockingDialog'] = async (
        device,
      ) => {
        const sample = await observation.readBlockingDialog(device);
        if (dispatched) vi.setSystemTime(Date.now() + elapsed);
        return sample;
      };
      const task = withRequestDeadline(requestId, 50, async () => {
        const response = await pressInApp(
          { ...observation, readBlockingDialog, readAppState },
          requestId,
        );
        if (!response) throw new Error('Expected a press response');
        return response;
      });
      await vi.advanceTimersByTimeAsync(0);
      if (elapsed === 0) {
        expect(readAppState).toHaveBeenCalledTimes(1);
        expect(await task).toMatchObject({ ok: true });
      } else {
        expect(await task).toMatchObject({
          ok: false,
          error: { details: { reason: 'daemon_request_timeout', timeoutMs: 50 } },
        });
        expect(readAppState).not.toHaveBeenCalled();
      }
      expect(mockTapPoint).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

test('an unknown focus after the press reads the blocking dialog again after the escape guard', async () => {
  const { observation, dumps } = dumpsOnlyObservation('');

  const response = await pressInApp(observation);

  expect(response).toMatchObject({ ok: true });
  // The shared read walks both window dumps. The escape guard's foreground read walks both window
  // dumps and the activity dump. The after-command check walks both window dumps again, so it is not
  // older than the guard's reads. Separate reads cost 8: the guard also read app focus over the same
  // three dumps.
  expect(dumps).toEqual({ pre: 1, post: 7 });
});

test('a blocking dialog that appears during the escape guard reads after an unknown focus is reported', async () => {
  const { observation: inApp } = focusAnswerObservation(APP);
  const anr = makeAnrDialogObservation(APP);
  let dialogUp = false;
  const observation: AndroidObservationAdapter = {
    ...anr.observation,
    readBlockingDialog: async (device) => {
      if (!dispatched) return await inApp.readBlockingDialog(device);
      return dialogUp ? await anr.observation.readBlockingDialog(device) : { status: 'unknown' };
    },
    readAppFocus: async (device, appBundleId, options) =>
      await (dispatched ? anr.observation : inApp).readAppFocus(device, appBundleId, options),
    // The dialog appears while the escape guard reads the foreground.
    readAppState: async () => {
      if (dispatched) dialogUp = true;
      return {};
    },
  };

  const response = await pressInApp(observation);

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      message: expect.stringContaining(`Android app ANR appeared after press; ${APP} was closed`),
    },
  });
  expect(anr.events).toContain(`open ${APP}`);
});

test('a permission prompt after the press reads one blocking-dialog dump and one foreground dump', async () => {
  const { observation, dumps } = dumpsOnlyObservation(focusDump(PERMISSION));

  await pressInApp(observation);

  // Separate reads cost 3: app focus, foreground, and the after-command check.
  expect(dumps).toEqual({ pre: 1, post: 2 });
});

test('a launcher after the press reads one blocking-dialog dump and one foreground dump', async () => {
  const { observation, dumps } = dumpsOnlyObservation(focusDump(LAUNCHER));

  await expect(pressInApp(observation)).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  // Separate reads cost 2 as well: app focus and foreground.
  expect(dumps).toEqual({ pre: 1, post: 2 });
});

test.each([
  ['a dumps-only host', () => dumpsOnlyObservation(focusDump(PERMISSION)).observation],
  ['a focus-answering host', () => focusAnswerObservation(PERMISSION).observation],
])('a permission prompt after the press still warns on %s', async (_host, makeObservation) => {
  const response = await pressInApp(makeObservation());

  expect(response).toMatchObject({
    ok: true,
    data: { warning: expect.stringMatching(/^press .+ opened an Android permission dialog/) },
  });
});

test.each([
  ['a dumps-only host', () => dumpsOnlyObservation(focusDump(LAUNCHER)).observation],
  ['a focus-answering host', () => focusAnswerObservation(LAUNCHER).observation],
])('a launcher after the press is still refused on %s', async (_host, makeObservation) => {
  await expect(pressInApp(makeObservation())).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { expectedPackage: APP, foregroundPackage: LAUNCHER },
  });
});

test('an app ANR after the press is still recovered and reported', async () => {
  const { observation: inApp } = focusAnswerObservation(APP);
  const anr = makeAnrDialogObservation(APP);
  const observation: AndroidObservationAdapter = {
    ...anr.observation,
    readBlockingDialog: async (device) =>
      await (dispatched ? anr.observation : inApp).readBlockingDialog(device),
    readAppFocus: async (device, appBundleId, options) =>
      await (dispatched ? anr.observation : inApp).readAppFocus(device, appBundleId, options),
  };

  const response = await pressInApp(observation);

  expect(response).toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      message: expect.stringContaining(`Android app ANR appeared after press; ${APP} was closed`),
    },
  });
  expect(anr.events).toContain(`open ${APP}`);
});

test.each(['timeout', 'empty'])(
  'canceling a pending foreground dump stops the press before fallback on %s output',
  async (outcome) => {
    const requestId = 'cancel-foreground-dump';
    const registration = registerRequestAbort(requestId);
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let postReads = 0;
    const aborted = vi.fn();
    const observation = createAndroidObservationAdapter({
      runAdb: async (_device, args, options) => {
        if (!dispatched || ++postReads !== 2) {
          return { exitCode: 0, stdout: focusDump(APP), stderr: '' };
        }
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              aborted();
              resolve();
            },
            { once: true },
          );
          started();
        });
        if (outcome === 'timeout') {
          throw new AppError('COMMAND_FAILED', 'adb timed out', { args, timeoutMs: 10_000 });
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      readSnapshotNodes: async () => [],
      openApp: async () => undefined,
    });
    try {
      const press = pressInApp(observation, requestId);
      await pending;
      markRequestCanceled(requestId);
      expect(aborted).toHaveBeenCalledTimes(1);
      expect(await press).toMatchObject({
        ok: false,
        error: { details: { reason: 'request_canceled' } },
      });
      expect(postReads).toBe(2);
      expect(mockTapPoint).toHaveBeenCalledTimes(1);
    } finally {
      clearRequestCanceled(requestId, registration);
    }
  },
);

test('a canceled press dispatches its tap once and never replays it', async () => {
  const requestId = 'android-press-canceled';
  registerRequestAbort(requestId);
  try {
    mockTapPoint.mockImplementation(async () => {
      dispatched = true;
      markRequestCanceled(requestId);
      return { pressed: true };
    });
    const { observation } = dumpsOnlyObservation(focusDump(APP));

    const response = await pressInApp(observation, requestId);

    expect(response).toMatchObject({
      ok: false,
      error: { details: { reason: 'request_canceled' } },
    });
    expect(mockTapPoint).toHaveBeenCalledTimes(1);
  } finally {
    clearRequestCanceled(requestId);
  }
});
