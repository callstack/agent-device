import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';

import type { CdpSession } from './cdp.ts';
import { NAVIGATION_KEYS } from './keys.ts';
import type { TvConnection, TvSession } from './tv.ts';

const { sleep } = vi.hoisted(() => ({
  sleep: vi.fn(
    async (_milliseconds: number, _value?: unknown, _options?: { signal?: AbortSignal }) =>
      undefined,
  ),
}));

vi.mock('node:timers/promises', () => ({
  setTimeout: sleep,
}));

const { createPageInteractor } = await import('./page-interactor.ts');

function createSession(
  sendImpl?: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const page: CdpSession = {
    send: async <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ) => {
      calls.push({ method, params });
      return (sendImpl ? await sendImpl(method, params) : {}) as T;
    },
    evaluate: async <T>(_expression: string) => undefined as T,
    on: () => undefined,
    onClose: () => undefined,
    close: () => undefined,
  };
  const tv: TvConnection = {
    id: 'tv-1',
    name: 'Living Room TV',
    launch: async () => {
      throw new Error('not implemented');
    },
    close: async () => undefined,
    listApps: async () => [],
  };
  const session: TvSession = {
    tv,
    label: 'webOS',
    logs: new Map(),
    operations: new Set(),
    retirementAbort: new AbortController(),
    appId: 'com.example.app',
    removals: new Map(),
    page,
  };
  return { session, calls };
}

beforeEach(() => {
  sleep.mockReset();
  sleep.mockResolvedValue(undefined);
});

test('type and fill pace characters with delayMs when positive', async () => {
  const events: unknown[] = [];
  const { session } = createSession(async (method, params) => {
    if (method === 'Input.insertText') events.push(['insertText', params?.text]);
    return {};
  });
  sleep.mockImplementation(async (ms) => {
    if (ms === 25 || ms === 50) events.push(['sleep', ms]);
  });
  const interactor = createPageInteractor(session, NAVIGATION_KEYS);

  await interactor.type('a😀b', 25);
  await interactor.fill(10, 20, 'xy', 50);

  assert.deepEqual(events, [
    ['insertText', 'a'],
    ['sleep', 25],
    ['insertText', '😀'],
    ['sleep', 25],
    ['insertText', 'b'],
    ['insertText', 'x'],
    ['sleep', 50],
    ['insertText', 'y'],
  ]);
});

test('type and fill skip pacing sleep for non-positive delayMs, empty, or single-character text', async () => {
  const { session, calls } = createSession();
  const interactor = createPageInteractor(session, NAVIGATION_KEYS);

  await interactor.type('hello');
  await interactor.type('world', 0);
  await interactor.type('neg', -5);
  await interactor.type('a', 25);
  await interactor.type('😀', 25);
  await interactor.type('', 25);
  await interactor.fill(10, 20, 'z', 50);
  await interactor.fill(10, 20, '', 50);

  assert.deepEqual(
    calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params),
    [
      { text: 'hello' },
      { text: 'world' },
      { text: 'neg' },
      { text: 'a' },
      { text: '😀' },
      { text: '' },
      { text: 'z' },
    ],
  );
  // Only hover (60ms) and press (100ms) sleeps should occur; never the 25ms or 50ms typing delays.
  const typingSleeps = sleep.mock.calls.filter(([ms]) => ms === 25 || ms === 50);
  assert.deepEqual(typingSleeps, []);
});

test('type stops pacing when the request signal aborts between characters', async () => {
  const { session, calls } = createSession();
  const controller = new AbortController();
  sleep.mockImplementation(async (_ms, _value, options) => {
    assert.ok(options?.signal);
    controller.abort(new AppError('COMMAND_FAILED', 'request canceled', { dispatched: 'no' }));
    assert.equal(options.signal.aborted, true);
    throw Object.assign(new Error('The operation was aborted', { cause: options.signal.reason }), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
  });
  const interactor = createPageInteractor(session, NAVIGATION_KEYS, controller.signal);

  await assert.rejects(
    () => interactor.type('abc', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 1);
      return true;
    },
  );
  assert.deepEqual(
    calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params),
    [{ text: 'a' }],
  );
});

test('type stops pacing when the TV lease retires between characters', async () => {
  const { session, calls } = createSession();
  sleep.mockImplementation(async (_ms, _value, options) => {
    assert.ok(options?.signal);
    session.retirementAbort.abort();
    assert.equal(options.signal.aborted, true);
    throw Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      code: 'ABORT_ERR',
    });
  });
  const interactor = createPageInteractor(session, NAVIGATION_KEYS);

  await assert.rejects(
    () => interactor.type('abc', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.match(error.message, /webOS TV lease ended/);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 1);
      return true;
    },
  );
  assert.deepEqual(
    calls.filter((call) => call.method === 'Input.insertText').map((call) => call.params),
    [{ text: 'a' }],
  );
});

test('type and fill disclose partial dispatch when a later character fails', async () => {
  let insertCount = 0;
  const { session } = createSession(async (method) => {
    if (method === 'Input.insertText') {
      insertCount += 1;
      if (insertCount === 2 || insertCount === 4) {
        throw new AppError('COMMAND_FAILED', 'cdp failed', { dispatched: 'no' });
      }
    }
    return {};
  });
  const interactor = createPageInteractor(session, NAVIGATION_KEYS);

  await assert.rejects(
    () => interactor.type('abc', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 1);
      return true;
    },
  );

  await assert.rejects(
    () => interactor.fill(10, 20, 'xy', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 3);
      return true;
    },
  );
});

test('fill finishes press when request signal aborts and discloses prior dispatch steps', async () => {
  const { session, calls } = createSession();
  const controller = new AbortController();
  sleep.mockImplementation(async (ms, _value, options) => {
    assert.equal(options?.signal, session.retirementAbort.signal);
    if (ms === 100) {
      controller.abort(new AppError('COMMAND_FAILED', 'request canceled', { dispatched: 'no' }));
      assert.equal(options?.signal?.aborted, false);
    }
  });
  const interactor = createPageInteractor(session, NAVIGATION_KEYS, controller.signal);

  await assert.rejects(
    () => interactor.fill(10, 20, 'xy', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 2);
      return true;
    },
  );
  assert.deepEqual(
    calls
      .filter((call) => call.method === 'Input.dispatchMouseEvent')
      .map((call) => call.params.type)
      .slice(-2),
    ['mousePressed', 'mouseReleased'],
  );
  assert.deepEqual(
    calls.filter((call) => call.method === 'Input.insertText'),
    [],
  );

  const firstInsertFail = createSession(async (method) => {
    if (method === 'Input.insertText') {
      throw new AppError('COMMAND_FAILED', 'cdp failed', { dispatched: 'no' });
    }
    return {};
  });
  sleep.mockReset();
  sleep.mockResolvedValue(undefined);
  const failingInteractor = createPageInteractor(firstInsertFail.session, NAVIGATION_KEYS);

  await assert.rejects(
    () => failingInteractor.fill(10, 20, 'xy', 25),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.dispatchedSteps, 2);
      return true;
    },
  );
});
