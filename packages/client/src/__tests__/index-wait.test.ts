import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAgentDeviceClient } from '../index.ts';
import { createClientTransport } from '@agent-device/test-kit';

test('client.command.wait rejects oversized waits before transport', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: { waitedMs: 0 } }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
  const tooLong = 2_147_453_648;

  await assert.rejects(client.command.wait({ durationMs: tooLong }), { code: 'INVALID_ARGS' });
  await assert.rejects(client.command.wait({ text: 'Ready', timeoutMs: tooLong }), {
    code: 'INVALID_ARGS',
  });
  assert.equal(setup.calls.length, 0);

  await client.command.wait({ durationMs: tooLong - 1 });
  assert.deepEqual(setup.calls[0]?.positionals, [String(tooLong - 1)]);
});

test('client.batch.run rejects an oversized explicit timeout on a fixed wait before transport', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: {} }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  await assert.rejects(
    client.batch.run({
      steps: [{ command: 'wait', input: { durationMs: 0, timeoutMs: 2_147_453_648 } }],
    }),
    { code: 'INVALID_ARGS' },
  );
  assert.equal(setup.calls.length, 0);
});

test('client.command.wait round-trips strict wait absent positionals', async () => {
  const setup = createClientTransport(async () => ({ ok: true, data: { waitedMs: 0 } }));
  const client = createAgentDeviceClient(setup.config, { transport: setup.transport });

  await client.command.wait({ absent: 'label="Removed"', timeoutMs: 2500 });

  assert.equal(setup.calls[0]?.command, 'wait');
  assert.deepEqual(setup.calls[0]?.positionals, ['absent', 'label="Removed"', '2500']);

  await assert.rejects(
    async () => await client.command.wait({ absent: 'label="Removed"', depth: 2 }),
    /wait absent does not support --depth/,
  );
  await assert.rejects(
    async () => await client.command.wait({ absent: 'label="Removed"', scope: 'Root' }),
    /wait absent does not support --scope/,
  );
});
