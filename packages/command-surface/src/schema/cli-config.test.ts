import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { pluginHome } from '@agent-device/test-kit';
import { resolveConfigDefaults } from './cli-config.ts';

test('AGENT_DEVICE_HOME relocates user defaults; project and explicit config cannot select plugins', () => {
  const { home, env } = pluginHome();
  const cliFlags = { help: false, version: false, json: false };
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ session: 'custom-home', plugins: {} }),
  );
  const options = { command: 'snapshot', cwd: home, cliFlags, env };
  assert.equal(resolveConfigDefaults(options).flags.session, 'custom-home');
  fs.writeFileSync(path.join(home, 'agent-device.json'), JSON.stringify({ plugins: {} }));
  assert.throws(() => resolveConfigDefaults(options), { code: 'INVALID_ARGS' });
  const explicit = {
    ...options,
    cliFlags: { ...cliFlags, config: path.join(home, 'config.json') },
  };
  assert.throws(() => resolveConfigDefaults(explicit), { code: 'INVALID_ARGS' });
  const relative = { AGENT_DEVICE_HOME: './relative' };
  // The rejection is owned by resolveUserConfigPath (host-kit); what this loader owes its own
  // callers is surfacing it, which the direct call below would not have proven.
  assert.throws(() => resolveConfigDefaults({ ...options, env: relative }), {
    code: 'INVALID_ARGS',
  });
});

test('open requires a per-invocation voice opt-in', () => {
  const { home, env } = pluginHome();
  const options = {
    command: 'open',
    cwd: home,
    cliFlags: { help: false, version: false, json: false },
    env: { ...env, AGENT_DEVICE_VOICE: 'true' },
  };
  assert.equal(resolveConfigDefaults(options).flags.voice, undefined);

  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ voice: true }));
  assert.throws(() => resolveConfigDefaults(options), { code: 'INVALID_ARGS' });
  const explicit = { ...options, env: { ...env, AGENT_DEVICE_CONFIG: config } };
  assert.throws(() => resolveConfigDefaults(explicit), { code: 'INVALID_ARGS' });
});
