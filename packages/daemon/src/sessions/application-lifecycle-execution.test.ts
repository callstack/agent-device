import { afterEach, expect, test, vi } from 'vitest';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
  withRequestDeadline,
} from '@agent-device/host-kit/request';
import type { ApplicationLifecycleExecution } from '@agent-device/contracts/application-lifecycle-runtime';
import { applicationLifecycleExecutionFromRequest } from './application-lifecycle-execution.ts';

const NOW_MS = 1_000_000;

afterEach(() => {
  vi.useRealTimers();
});

function openExecution(requestId: string | undefined): ApplicationLifecycleExecution {
  return applicationLifecycleExecutionFromRequest(
    {
      token: 'token',
      session: 'default',
      command: 'open',
      positionals: ['com.example.app'],
      meta: { requestId },
    },
    '/tmp/request.log',
  );
}

test('an enforced request deadline is the deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_MS);
  let execution: ApplicationLifecycleExecution | undefined;
  await withRequestDeadline('open-in-bounded-batch', 20_000, async () => {
    execution = openExecution('open-in-bounded-batch');
    return { ok: true, data: {} };
  });
  expect(execution?.requestDeadlineAtMs).toBe(NOW_MS + 20_000);
});

test.each([2_000, 8_000])(
  'a nested open uses the earlier of its attempt and live parent deadline (%i ms)',
  async (parentMs) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    await withRequestDeadline('suite', parentMs, async () => {
      const attempt = registerRequestAbort('attempt', 'suite', {
        resultDeadlineMs: NOW_MS + 5_000,
      });
      try {
        expect(openExecution('attempt').requestDeadlineAtMs).toBe(
          NOW_MS + Math.min(5_000, parentMs),
        );
        return { ok: true, data: {} };
      } finally {
        clearRequestAbortRegistration(attempt);
      }
    });
  },
);

test('a request no transport admitted has no deadline', () => {
  expect(openExecution(undefined).requestDeadlineAtMs).toBeUndefined();
  expect(openExecution('never-admitted').requestDeadlineAtMs).toBeUndefined();
});

test.each([true, false, 'false', 'true', 1, {}])(
  'open execution requires boolean true for voice input (%j)',
  (voice) => {
    const execution = applicationLifecycleExecutionFromRequest(
      {
        token: 'token',
        session: 'default',
        command: 'open',
        positionals: ['com.example.app'],
        // @ts-expect-error A daemon request can carry untyped JSON.
        flags: { voice },
      },
      '/tmp/request.log',
    );
    expect(execution.voice).toBe(voice === true ? true : undefined);
  },
);
