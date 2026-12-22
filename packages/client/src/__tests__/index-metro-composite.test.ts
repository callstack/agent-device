import { test, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClientTransport, mkdtempForTestSync } from '@agent-device/test-kit';
import { createSdkClient } from '../index.ts';

test('local composite commands default to the SDK cwd and keep explicit overrides', async () => {
  const cwd = mkdtempForTestSync('metro-caller-');
  const path = join(cwd, 'open.ad');
  writeFileSync(path, 'open Demo --metro-port 8085\n');
  const { calls, transport } = createClientTransport(() => ({ ok: true, data: {} }));
  const client = createSdkClient({}, { host: { cwd, env: {} }, transport });
  await client.replay.run({ path });
  await client.replay.test({ paths: [path] });
  await client.batch.run({ steps: [{ command: 'open', input: { app: 'Demo', metroPort: 8085 } }] });
  await client.replay.run({ path, cwd: '/explicit' });
  const configured = createSdkClient({ cwd }, { host: { cwd: '/different', env: {} }, transport });
  await configured.replay.run({ path: 'open.ad' });
  expect(calls.map((call) => call.meta?.cwd)).toEqual([
    undefined,
    undefined,
    undefined,
    '/explicit',
    cwd,
  ]);
  expect(calls.map((call) => call.meta?.metroProjectRoot)).toEqual([
    cwd,
    cwd,
    cwd,
    '/explicit',
    cwd,
  ]);
});

test('batch projects flat open hints before step runtime and parent defaults', async () => {
  const { calls, transport } = createClientTransport(() => ({ ok: true, data: {} }));
  const client = createSdkClient(
    { runtime: { metroPort: 8081 } },
    { host: { cwd: '/caller', env: {} }, transport },
  );
  await client.batch.run({
    steps: [
      { command: 'open', input: { app: 'Demo', metroPort: 8085 } },
      { command: 'open', input: { app: 'Demo', metroHost: 'remote' } },
      { command: 'open', input: { app: 'Demo', metroPort: 8086, metroReverse: false } },
      {
        command: 'open',
        input: { app: 'Demo', metroPort: 8085 },
        runtime: { metroHost: 'override', metroPort: 9000 },
      },
      { command: 'open', input: { app: 'Demo' } },
    ],
  });
  expect(calls[0]?.runtime).toEqual({ metroPort: 8081 });
  expect(calls[0]?.flags?.batchSteps).toMatchObject([
    { runtime: { metroPort: 8085 } },
    { runtime: { metroHost: 'remote', metroPort: undefined } },
    { runtime: { metroPort: 8086 }, flags: { metroReverse: false } },
    { runtime: { metroHost: 'override', metroPort: 9000 } },
    { runtime: undefined },
  ]);
});

test('a remote daemon receives neither a client project root nor automatic forwarding', async () => {
  const cwd = mkdtempForTestSync('metro-caller-');
  const { calls, transport } = createClientTransport(() => ({ ok: true, data: {} }));
  const client = createSdkClient(
    { daemonBaseUrl: 'https://fleet.example.test', stateDir: cwd },
    { host: { cwd, env: {} }, transport },
  );
  using probe = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected local probe'));
  await client.apps.open({ app: 'Demo', runtime: { metroPort: 8085 } });
  await client.batch.run({ steps: [{ command: 'open', input: { app: 'Demo', metroPort: 8085 } }] });
  expect(probe).not.toHaveBeenCalled();
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.meta?.metroProjectRoot).toBeUndefined();
  expect(calls[0]?.flags?.metroReverse).toBeUndefined();
  expect(calls[0]?.runtime).toEqual({ metroPort: 8085 });
});
