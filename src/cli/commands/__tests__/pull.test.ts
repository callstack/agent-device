import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { AppError } from '@agent-device/kernel/errors';
import { getCliCommandSchema } from '@agent-device/command-surface';
import { pullCommand } from '../pull.ts';

const mocks = vi.hoisted(() => ({
  pullIosAppGroupFile: vi.fn(),
  writeCommandOutput: vi.fn(),
}));

vi.mock('../../../platform-runtime/apple-app-group.ts', () => ({
  pullIosAppGroupFile: mocks.pullIosAppGroupFile,
}));

vi.mock('../shared.ts', () => ({
  writeCommandOutput: mocks.writeCommandOutput,
}));

const HOST = { env: {}, cwd: '/tmp' };
const CLIENT = {} as AgentDeviceClient;
const BASE_FLAGS = { json: false, help: false, version: false };

beforeEach(() => {
  mocks.pullIosAppGroupFile.mockReset();
  mocks.writeCommandOutput.mockReset();
});

test('pull schema exposes remote-path, local-path, --app-group, and explicit-only --app', () => {
  const schema = getCliCommandSchema('pull');
  assert.ok(schema);
  assert.deepEqual(schema.positionalArgs, ['remote-path', 'local-path']);
  assert.deepEqual(schema.allowedFlags, ['appGroup', 'targetApp']);
  assert.deepEqual(schema.explicitOnlyFlags, ['targetApp']);
});

test('pull validates positionals, --app-group, and platform', async () => {
  await assert.rejects(
    async () =>
      await pullCommand({
        positionals: ['state.json'],
        flags: { ...BASE_FLAGS, appGroup: 'group.com.example.shared' },
        host: HOST,
        client: CLIENT,
      }),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    async () =>
      await pullCommand({
        positionals: ['state.json', './out.json'],
        flags: { ...BASE_FLAGS },
        host: HOST,
        client: CLIENT,
      }),
    (error: unknown) => error instanceof AppError && error.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    async () =>
      await pullCommand({
        positionals: ['state.json', './out.json'],
        flags: { ...BASE_FLAGS, appGroup: 'group.com.example.shared', platform: 'android' },
        host: HOST,
        client: CLIENT,
      }),
    (error: unknown) => error instanceof AppError && error.code === 'UNSUPPORTED_OPERATION',
  );
  assert.equal(mocks.pullIosAppGroupFile.mock.calls.length, 0);
});

test('pull forwards flags to pullIosAppGroupFile and writes structured output', async () => {
  const result = {
    platform: 'ios' as const,
    deviceId: 'SIM-1',
    deviceName: 'iPhone 16',
    kind: 'simulator' as const,
    appGroup: 'group.com.example.shared',
    appBundleId: 'com.example.app',
    remotePath: 'Library/state.json',
    localPath: './out.json',
  };
  mocks.pullIosAppGroupFile.mockResolvedValueOnce(result);

  const handled = await pullCommand({
    positionals: ['Library/state.json', './out.json'],
    flags: {
      ...BASE_FLAGS,
      appGroup: 'group.com.example.shared',
      targetApp: 'com.example.app',
      udid: 'SIM-1',
      platform: 'ios',
      json: true,
    },
    host: HOST,
    client: CLIENT,
  });

  assert.equal(handled, true);
  assert.deepEqual(mocks.pullIosAppGroupFile.mock.calls[0]?.[0], {
    host: HOST,
    appGroup: 'group.com.example.shared',
    remotePath: 'Library/state.json',
    outPath: '/tmp/out.json',
    appBundleId: 'com.example.app',
    udid: 'SIM-1',
    deviceName: undefined,
    iosSimulatorDeviceSet: undefined,
  });
  assert.equal(mocks.writeCommandOutput.mock.calls[0]?.[1], result);
  const rendered = mocks.writeCommandOutput.mock.calls[0]?.[2]?.();
  assert.match(rendered, /group\.com\.example\.shared:Library\/state\.json/);
});
