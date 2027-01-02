import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
} from './revyl-backend.fixtures.ts';

const CONNECTION = 'GET /api/v1/execution/streaming/worker-connection/run-1';
const HEALTH = 'GET /api/v1/execution/device-proxy/run-1/health';
const openBackends: RevylFixtureBackend[] = [];

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

test('a lease start keeps polling when Revyl answers the worker-connection read with a 500', async () => {
  let connectionPolls = 0;
  const fixture = await startRevylFixtureBackend({
    respond: {
      [CONNECTION]: () => {
        connectionPolls += 1;
        return connectionPolls === 1
          ? { status: 500, body: { detail: 'Internal server error' } }
          : {
              body: {
                status: 'ready',
                workflow_run_id: 'run-1',
                worker_ws_url: 'wss://worker.test/ws',
              },
            };
      },
    },
  });
  openBackends.push(fixture);
  const runtime = fixture.createRuntime({ deviceModel: 'Pixel 7' });

  const allocation = await runtime.leaseLifecycle?.allocate?.(revylLease('android'), {
    initialApp: 'https://apps.test/app.apk',
    flags: { device: 'Pixel 7' },
  });

  assert.ok(allocation);
  assert.deepEqual(
    fixture.paths().filter((path) => path === CONNECTION),
    [CONNECTION, CONNECTION],
  );
});

test('a lease start still fails on a worker-connection answer that is not a server error', async () => {
  const fixture = await startRevylFixtureBackend({
    respond: { [CONNECTION]: { status: 403, body: { detail: 'Forbidden' } } },
  });
  openBackends.push(fixture);
  const runtime = fixture.createRuntime({ deviceModel: 'Pixel 7' });

  await assert.rejects(
    async () =>
      await runtime.leaseLifecycle?.allocate?.(revylLease('android'), {
        initialApp: 'https://apps.test/app.apk',
        flags: { device: 'Pixel 7' },
      }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'UNAUTHORIZED' &&
      error.details?.providerStatus === 403,
  );
  assert.deepEqual(
    fixture.paths().filter((path) => path === CONNECTION),
    [CONNECTION],
  );
});

test('the wait for a ready device asks for health once per poll', async () => {
  const fixture = await startRevylFixtureBackend({ healthNotReady503Polls: 10 });
  openBackends.push(fixture);
  const runtime = fixture.createRuntime();

  // Shorter than the poll beat, and longer than the first delay of a transport replay.
  await assert.rejects(
    async () =>
      await runtime.leaseLifecycle?.allocate?.(revylLease('ios'), { deadline: Date.now() + 1_000 }),
    (error: unknown) => error instanceof AppError && error.details?.reason === 'provider-not-ready',
  );
  assert.deepEqual(
    fixture.paths().filter((path) => path === HEALTH),
    [HEALTH],
  );
});

test('an iOS scroll reads the screen size again after one transient failure', async () => {
  const size = { screen_width: 440, screen_height: 956 };
  const healthy = { body: { status: 'ok', device_connected: true, platform: 'ios', ...size } };
  const answers = [healthy, { status: 503, body: { detail: 'worker not attached' } }];
  const fixture = await startRevylFixtureBackend({
    respond: { [HEALTH]: () => answers.shift() ?? healthy },
  });
  openBackends.push(fixture);
  const runtime = fixture.createRuntime();
  await runtime.leaseLifecycle?.allocate?.(revylLease('ios'));
  const devices = await runtime.deviceInventoryProvider?.({
    leaseProvider: 'revyl',
    leaseId: 'lease-1',
    platform: 'ios',
  });
  await runtime.getInteractor(devices![0]!)?.scroll?.('down');

  assert.deepEqual(
    fixture.paths().filter((path) => path === HEALTH),
    [HEALTH, HEALTH, HEALTH],
  );
  assert.equal(fixture.bodyFor('drag').start_x, 220);
});
