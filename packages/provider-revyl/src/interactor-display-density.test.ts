import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
} from './revyl-backend.fixtures.ts';

/**
 * Revyl reports the display density on the device session as `device_scale_factor`, which is
 * already physical pixels per dp: 2.625 on a 420 dpi Pixel 7.
 */
const openBackends: RevylFixtureBackend[] = [];

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

async function liveInteractor(platform: 'ios' | 'android', deviceSession: Record<string, unknown>) {
  const fixture = await startRevylFixtureBackend({ deviceSession });
  openBackends.push(fixture);
  const runtime = fixture.createRuntime();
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
    const { fixture, readDisplayDensity, sessionId } = await liveInteractor(
      'android',
      deviceSession,
    );

    assert.equal(await readDisplayDensity(), pixelDensity);
    assert.deepEqual(sessionReads(fixture), [`GET /api/v1/execution/device-sessions/${sessionId}`]);
  },
);

test('each density read asks the device session again', async () => {
  const { fixture, readDisplayDensity } = await liveInteractor('android', {
    device_scale_factor: 2.625,
  });

  assert.equal(await readDisplayDensity(), 2.625);
  assert.equal(await readDisplayDensity(), 2.625);
  assert.equal(sessionReads(fixture).length, 2);
});

test('an iOS session reads no density and asks Revyl nothing', async () => {
  const { fixture, readDisplayDensity } = await liveInteractor('ios', {
    device_scale_factor: 3,
  });

  assert.equal(await readDisplayDensity(), undefined);
  assert.deepEqual(sessionReads(fixture), []);
});
