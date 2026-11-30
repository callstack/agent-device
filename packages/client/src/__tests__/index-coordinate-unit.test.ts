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

test('fractional pixel amounts reach the daemon in any unit, which checks them for whole pixels', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: { results: [] } }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  await client.interactions.fling({ direction: 'up', x: 100, y: 600, distance: 12.5 });
  await client.batch.run({
    steps: [
      { command: 'scroll', input: { direction: 'down', pixels: 12.5 } },
      { command: 'press', input: { x: 1, y: 2, jitterPx: 1.5 } },
    ],
  });

  expect(setup.calls[0]?.input).toMatchObject({ kind: 'fling', distance: 12.5 });
  expect(setup.calls[1]?.flags?.batchSteps).toMatchObject([
    { flags: { pixels: 12.5 } },
    { flags: { jitterPx: 1.5 } },
  ]);
});
