import assert from 'node:assert/strict';
import { afterEach, expect, test, vi } from 'vitest';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
  type RevylFixtureOptions,
  type RevylFixtureResponse,
} from './revyl-backend.fixtures.ts';
import { revylSessionIdForLease } from './device.ts';
import type { RevylRuntime } from './runtime.ts';

const openSessions: { fixture: RevylFixtureBackend; runtime: RevylRuntime }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    openSessions.splice(0).map(async ({ fixture, runtime }) => {
      await runtime.shutdown();
      await fixture.close();
    }),
  );
});

async function liveInteractor(platform: 'ios' | 'android', options: RevylFixtureOptions) {
  const fixture = await startRevylFixtureBackend(options);
  const runtime = fixture.createRuntime();
  openSessions.push({ fixture, runtime });
  await runtime.leaseLifecycle?.allocate?.(revylLease(platform));
  const device = (
    await runtime.deviceInventoryProvider?.({
      leaseProvider: 'revyl',
      leaseId: 'lease-1',
      platform,
    })
  )?.[0];
  assert.ok(device, 'Expected the live session to be listed.');
  const interactor = runtime.getInteractor(device);
  assert.ok(interactor?.readDisplayDensity, 'Expected a live session interactor.');
  const sessionId = fixture.requests.find((request) => request.path.endsWith('/start_device'))?.body
    ?.session_id;
  return { fixture, readDisplayDensity: interactor.readDisplayDensity.bind(interactor), sessionId };
}

const sessionReads = (fixture: RevylFixtureBackend) =>
  fixture.paths().filter((request) => request.includes('/device-sessions/'));

/** A live Android session whose device session read gets this one answer. */
const androidAnswering = (answer: RevylFixtureResponse | (() => RevylFixtureResponse)) =>
  liveInteractor('android', {
    respond: {
      [`GET /api/v1/execution/device-sessions/${revylSessionIdForLease('lease-1')}`]: answer,
    },
  });

/**
 * Revyl reports the display density on the device session as `device_scale_factor`, which is
 * already physical pixels per dp: 2.625 on a 420 dpi Pixel 7.
 */
test.each([
  { deviceSession: { device_scale_factor: 2.625 }, pixelDensity: 2.625 },
  { deviceSession: { device_scale_factor: 3 }, pixelDensity: 3 },
  { deviceSession: { screen_width: 1080, screen_height: 2400 }, pixelDensity: undefined },
  { deviceSession: { device_scale_factor: null }, pixelDensity: undefined },
  { deviceSession: { device_scale_factor: 0 }, pixelDensity: undefined },
  { deviceSession: { device_scale_factor: -2 }, pixelDensity: undefined },
  { deviceSession: { device_scale_factor: '2.625' }, pixelDensity: undefined },
])(
  'an Android session answering $deviceSession reads $pixelDensity',
  async ({ deviceSession, pixelDensity }) => {
    const { fixture, readDisplayDensity, sessionId } = await liveInteractor('android', {
      deviceSession,
    });

    assert.equal(await readDisplayDensity(), pixelDensity);
    assert.deepEqual(sessionReads(fixture), [`GET /api/v1/execution/device-sessions/${sessionId}`]);
  },
);

test('an Android session answering a null body reads no density', async () => {
  const { fixture, readDisplayDensity } = await androidAnswering({ body: null });

  assert.equal(await readDisplayDensity(), undefined);
  assert.equal(sessionReads(fixture).length, 1);
});

test('each density read asks the device session again', async () => {
  const { fixture, readDisplayDensity } = await liveInteractor('android', {
    deviceSession: { device_scale_factor: 2.625 },
  });

  assert.equal(await readDisplayDensity(), 2.625);
  assert.equal(await readDisplayDensity(), 2.625);
  assert.equal(sessionReads(fixture).length, 2);
});

test('a density read gets a 5 s budget and reports request_timeout when the budget ends', async () => {
  const budget = new AbortController();
  const request = new AbortController();
  const { fixture, readDisplayDensity } = await androidAnswering(() => {
    budget.abort(new DOMException('timed out', 'TimeoutError'));
    return { delayMs: 3_000, body: { device_scale_factor: 2.625 } };
  });
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);

  await expect(readDisplayDensity({ signal: request.signal })).rejects.toMatchObject({
    details: { reason: 'request_timeout' },
  });
  assert.deepEqual(timeout.mock.calls, [[5_000]]);
  assert.equal(request.signal.aborted, false);
  assert.equal(sessionReads(fixture).length, 1);
});

test('a density read Revyl answers with a transient failure is not resent', async () => {
  const { fixture, readDisplayDensity } = await androidAnswering({
    status: 503,
    body: { detail: 'Service Unavailable' },
  });

  await expect(readDisplayDensity()).rejects.toMatchObject({ details: { providerStatus: 503 } });
  assert.equal(sessionReads(fixture).length, 1);
});

test('the request signal cancels a density read in flight before its budget ends', async () => {
  const budget = new AbortController();
  const request = new AbortController();
  const { fixture, readDisplayDensity } = await androidAnswering(() => {
    request.abort();
    return { delayMs: 3_000, body: { device_scale_factor: 2.625 } };
  });
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);

  await expect(readDisplayDensity({ signal: request.signal })).rejects.toMatchObject({
    details: { reason: 'request_canceled' },
  });
  assert.equal(budget.signal.aborted, false);
  assert.equal(sessionReads(fixture).length, 1);
});

test('an iOS session reads no density and asks Revyl nothing', async () => {
  const { fixture, readDisplayDensity } = await liveInteractor('ios', {
    deviceSession: { device_scale_factor: 3 },
  });

  assert.equal(await readDisplayDensity(), undefined);
  assert.deepEqual(sessionReads(fixture), []);
});
