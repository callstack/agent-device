import { expect, expectTypeOf, test } from 'vitest';
import type { ResponseCoordinates } from '@agent-device/kernel/contracts';
import { createClientTransport } from '@agent-device/test-kit';
import { createAgentDeviceClient } from '../index.ts';

test('a client config default asks every request for dp and a call can override it', async () => {
  const setup = createClientTransport(async () => ({
    ok: true,
    data: { targetKind: 'point', x: 200, y: 450, coordinates: { unit: 'dp', pixelDensity: 2.5 } },
  }));
  const client = createAgentDeviceClient(
    { ...setup.config, coordinateUnit: 'dp' },
    { transport: setup.transport },
  );

  const press = await client.interactions.press({ x: 200, y: 450 });
  await client.interactions.press({ x: 200, y: 450, coordinateUnit: 'native' });
  await client.interactions.fling({ direction: 'up', x: 100, y: 600, distance: 12.5 });

  expectTypeOf(press.coordinates).toEqualTypeOf<ResponseCoordinates | undefined>();
  expect(setup.calls.map((call) => call.meta?.coordinateUnit)).toEqual(['dp', 'native', 'dp']);
  expect(setup.calls[2]?.input).toMatchObject({ kind: 'fling', distance: 12.5 });
});

test('a native batch refuses a fractional pixel amount before sending; a dp batch sends it', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: { results: [] } }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
  const steps = [
    { command: 'press', input: { x: 1, y: 2 } },
    { command: 'scroll', input: { direction: 'down', pixels: 12.5 } },
  ];

  await expect(client.batch.run({ steps })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Batch step 2 scroll input is invalid: Expected pixels to be an integer.',
  });
  await client.batch.run({ steps, coordinateUnit: 'dp' });

  expect(setup.calls).toHaveLength(1);
  expect(setup.calls[0]?.flags?.batchSteps).toMatchObject([{}, { flags: { pixels: 12.5 } }]);
});

test('a native fling refuses a fractional distance before sending; a dp fling sends it', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: {} }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  await expect(
    client.interactions.fling({ direction: 'up', x: 100, y: 600, distance: 12.5 }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS', message: 'Expected distance to be an integer.' });
  await client.interactions.fling({
    direction: 'up',
    x: 100,
    y: 600,
    distance: 12.5,
    coordinateUnit: 'dp',
  });

  expect(setup.calls).toHaveLength(1);
  expect(setup.calls[0]?.input).toMatchObject({ kind: 'fling', distance: 12.5 });
});

test('an open names its unit, and a call passes the density of an earlier label', async () => {
  const label = { unit: 'dp', pixelDensity: 2.75 } as const;
  const setup = createClientTransport(async () => ({
    ok: true,
    data: { session: 'default', snapshot: { nodes: [] }, coordinates: label },
  }));
  const client = createAgentDeviceClient(
    { ...setup.config, coordinateUnit: 'dp' },
    { transport: setup.transport },
  );

  const opened = await client.apps.open({ app: 'com.example.app', foreground: true });
  await client.interactions.press({ x: 10, y: 20, coordinateDensity: 2.75 });

  expect(opened.coordinates).toEqual(label);
  expect(setup.calls[1]?.meta).toMatchObject({ coordinateUnit: 'dp', coordinateDensity: 2.75 });
});
