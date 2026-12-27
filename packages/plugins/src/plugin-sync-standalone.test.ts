import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { pluginHome } from '@agent-device/test-kit';
import { startStandaloneDaemon } from './plugin-sync.ts';

vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  readVersion: () => '0.22.2',
}));
vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmd: vi.fn(),
}));

const LIMRUN = '@agent-device/limrun';

test('an abort during a standalone daemon npm install stops it, discards the stage and skips startup', async () => {
  const { home, env } = pluginHome();
  const installation = crypto.randomUUID();
  const directory = path.join(home, 'plugins', installation, 'node_modules', LIMRUN);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version: '0.22.1' }));
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ plugins: { [LIMRUN]: { installation } } }),
  );
  let npmStarted!: () => void;
  const started = new Promise<void>((resolve) => (npmStarted = resolve));
  // npm runs until its signal aborts, as runCmd stops a child.
  vi.mocked(runCmd).mockImplementation(
    (_command, _argv, options) =>
      new Promise((_resolve, reject) => {
        npmStarted();
        options?.signal?.addEventListener('abort', () => reject(new Error('npm stopped')));
      }),
  );
  const start = vi.fn(async () => 'runtime');
  const interrupted = new AbortController();

  const starting = startStandaloneDaemon({ env }, start, interrupted.signal);
  await started;
  interrupted.abort();

  assert.equal(await starting, undefined);
  assert.equal(start.mock.calls.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(home, 'plugins')), [installation]);
});
