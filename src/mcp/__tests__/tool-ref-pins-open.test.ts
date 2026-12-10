import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { createAgentDeviceClient } from '@agent-device/client';
import { createClientTransport } from '@agent-device/test-kit';
import { createCommandToolExecutor } from '../command-tools.ts';

type Call = { name: string; input: Record<string, unknown> };

function executorAnswering(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const executor = createCommandToolExecutor({
    createClient: () => ({}) as AgentDeviceClient,
    runCommand: async (_client, name, input) => {
      calls.push({ name, input });
      return (answer(name, input) ?? { message: 'Tapped' }) as never;
    },
  });
  return { executor, calls };
}

const lastPress = (calls: Call[]) => calls.filter((call) => call.name === 'press').at(-1)?.input;

test('open pins the refs of the snapshot it composed', async () => {
  const { executor, calls } = executorAnswering((name) =>
    name === 'open'
      ? { session: 'demo', snapshot: { nodes: [{ ref: 'e4' }], refsGeneration: 21 } }
      : undefined,
  );

  await executor.execute('open', { session: 'demo', app: 'Settings' });
  await executor.execute('press', { session: 'demo', ref: '@e4' });

  assert.deepEqual(lastPress(calls), { session: 'demo', ref: '@e4-s21' });
});

test('a reopen moves retained refs to its generation and keeps stale pins', async () => {
  const { executor, calls } = executorAnswering((name) => {
    if (name === 'snapshot') return { nodes: [{ ref: 'e2' }, { ref: 'e7' }], refsGeneration: 30 };
    if (name === 'open') {
      return { session: 'demo', snapshot: { nodes: [{ ref: 'e2' }], refsGeneration: 31 } };
    }
    return undefined;
  });

  await executor.execute('snapshot', { session: 'demo', interactiveOnly: true });
  await executor.execute('open', { session: 'demo', app: 'Settings' });
  await executor.execute('press', { session: 'demo', ref: '@e2' });
  assert.deepEqual(lastPress(calls), { session: 'demo', ref: '@e2-s31' });

  // e7 was absent from the reopened tree: its older pin is what makes the daemon refuse it as stale.
  await executor.execute('press', { session: 'demo', ref: '@e7' });
  assert.deepEqual(lastPress(calls), { session: 'demo', ref: '@e7-s30' });
});

test('an open without a composed snapshot leaves the pins alone', async () => {
  const opens = [
    { session: 'demo' },
    {
      session: 'demo',
      initialSnapshotError: { code: 'COMMAND_FAILED', message: 'capture failed' },
    },
    { session: 'demo', snapshot: { nodes: [{ ref: 'e2' }] } },
  ];
  for (const openResult of opens) {
    const { executor, calls } = executorAnswering((name) => {
      if (name === 'snapshot') return { nodes: [{ ref: 'e2' }], refsGeneration: 40 };
      if (name === 'open') return openResult;
      return undefined;
    });

    await executor.execute('snapshot', { session: 'demo' });
    await executor.execute('open', { session: 'demo', app: 'Settings', snapshot: false });
    await executor.execute('press', { session: 'demo', ref: '@e2' });

    assert.deepEqual(lastPress(calls), { session: 'demo', ref: '@e2-s40' });
  }
});

test('a press after open forwards the pinned ref through the client and daemon transport', async () => {
  const setup = createClientTransport((req) =>
    req.command === 'open'
      ? {
          ok: true,
          data: {
            session: 'demo',
            appBundleId: 'com.apple.Preferences',
            snapshot: { nodes: [{ index: 0, ref: 'e4', type: 'Button' }], refsGeneration: 21 },
          },
        }
      : { ok: true, data: { message: 'Tapped @e4' } },
  );
  const executor = createCommandToolExecutor({
    createClient: () => createAgentDeviceClient(setup.config, { transport: setup.transport }),
  });

  assert.equal(
    (await executor.execute('open', { session: 'demo', app: 'Settings' })).isError,
    false,
  );
  assert.equal((await executor.execute('press', { session: 'demo', ref: '@e4' })).isError, false);

  const press = setup.calls.find((call) => call.command === 'press');
  assert.deepEqual(press?.positionals, ['@e4-s21']);
});

test('a snapshot-first attach pins its refs like any snapshot', async () => {
  const { executor, calls } = executorAnswering((name) =>
    name === 'snapshot'
      ? {
          nodes: [{ ref: 'e7' }],
          refsGeneration: 52,
          appBundleId: 'com.example.app',
          attachedAppBundleId: 'com.example.app',
        }
      : undefined,
  );

  await executor.execute('snapshot', { session: 'demo', interactiveOnly: true });
  await executor.execute('press', { session: 'demo', ref: '@e7' });

  assert.deepEqual(lastPress(calls), { session: 'demo', ref: '@e7-s52' });
});

test('a press after a snapshot-first attach forwards the pinned ref through the transport', async () => {
  const setup = createClientTransport((req) =>
    req.command === 'snapshot'
      ? {
          ok: true,
          data: {
            nodes: [{ index: 0, ref: 'e7', type: 'Button' }],
            refsGeneration: 52,
            appBundleId: 'com.example.app',
            attachedAppBundleId: 'com.example.app',
          },
        }
      : { ok: true, data: { message: 'Tapped @e7' } },
  );
  const executor = createCommandToolExecutor({
    createClient: () => createAgentDeviceClient(setup.config, { transport: setup.transport }),
  });

  const snapshot = await executor.execute('snapshot', { session: 'demo', interactiveOnly: true });
  assert.equal(snapshot.isError, false);
  assert.equal((await executor.execute('press', { session: 'demo', ref: '@e7' })).isError, false);

  const press = setup.calls.find((call) => call.command === 'press');
  assert.deepEqual(press?.positionals, ['@e7-s52']);
});
