import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import { withCommandExecutorOverride, withCommandHost } from '@agent-device/host-kit/command';
import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { buildSimctlArgsForDevice, scopeSimctlArgsForDevice } from '../simctl.ts';
import { CORE_SIMULATOR_SIMCTL, developerDirWithRedundantFirstLaunch } from '../simctl-wrapper.ts';
import {
  createLocalAppleToolProvider,
  startLocalSimctl,
  withAppleToolProvider,
} from '../tool-provider.ts';
import type { AppleToolExecOptions } from '../tool-provider-types.ts';

vi.mock('../simctl-wrapper.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../simctl-wrapper.ts')>()),
  developerDirWithRedundantFirstLaunch: vi.fn(),
}));

const SELECTED = '/Applications/Xcode-26.app/Contents/Developer';
const SIMULATOR: DeviceInfo = {
  platform: 'apple',
  id: 'sim-1',
  name: 'iPhone 17',
  kind: 'simulator',
  target: 'mobile',
  simulatorSetPath: '/tmp/tenant/simulator-set',
};
const ARGS = scopeSimctlArgsForDevice(SIMULATOR, ['getenv', 'sim-1', 'HOME']);
const SCOPED = '--set /tmp/tenant/simulator-set getenv sim-1 HOME';

let bin: string;
beforeEach(() => {
  bin = mkdtempForTestSync('agent-device-simctl-launch-');
  vi.mocked(developerDirWithRedundantFirstLaunch).mockImplementation((chosenDir) => chosenDir);
});

async function runSimctl(script: string, options?: AppleToolExecOptions) {
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const host = { env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, cwd: bin };
  return await withCommandHost({ host, requestEnv: { DEVELOPER_DIR: SELECTED } }, async () =>
    createLocalAppleToolProvider().simctl.run(ARGS, options),
  );
}

const PRINT_LAUNCH = 'echo "$DEVELOPER_DIR|$EXTRA|$*"';

test('a redundant first launch is skipped with the set, the selection and overrides intact', async () => {
  const options = { envOverrides: { EXTRA: 'kept' } };
  const expected = `${SELECTED}|kept|${CORE_SIMULATOR_SIMCTL} ${SCOPED}\n`;
  assert.equal((await runSimctl(PRINT_LAUNCH, options)).stdout, expected);
  const capped = await runSimctl(PRINT_LAUNCH, { ...options, maxStdoutChars: 1_000 });
  assert.equal(capped.stdout, expected);
});

async function startSimctl(env?: (hostEnv: NodeJS.ProcessEnv) => NodeJS.ProcessEnv) {
  fs.writeFileSync(path.join(bin, 'xcrun'), `#!/bin/sh\n${PRINT_LAUNCH}\n`, { mode: 0o755 });
  const host = { env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, cwd: bin };
  const command = buildSimctlArgsForDevice(SIMULATOR, ['getenv', 'sim-1', 'HOME']);
  return await withCommandHost({ host, requestEnv: { DEVELOPER_DIR: SELECTED } }, async () => {
    const options = env ? { env: env(host.env) } : {};
    return (await (await startLocalSimctl(command, options)).wait).stdout;
  });
}

test('a long-running launch skips a redundant first launch', async () => {
  const direct = `${SELECTED}||${CORE_SIMULATOR_SIMCTL} ${SCOPED}\n`;
  assert.equal(await startSimctl(), direct);
  assert.equal(await startSimctl((hostEnv) => hostEnv), direct);
});

test('a long-running launch keeps the wrapper when first launch may be needed', async () => {
  vi.mocked(developerDirWithRedundantFirstLaunch).mockReturnValue(undefined);
  assert.equal(await startSimctl(), `${SELECTED}||simctl ${SCOPED}\n`);
});

test('a long-running launch keeps the wrapper for another environment or a scoped provider', async () => {
  const wrapped = `${SELECTED}||simctl ${SCOPED}\n`;
  assert.equal(await startSimctl((hostEnv) => ({ ...hostEnv })), wrapped);
  const scoped = withAppleToolProvider(createLocalAppleToolProvider(), async () => startSimctl());
  assert.equal(await scoped, wrapped);
});

test('the wrapper runs when first launch may be needed', async () => {
  vi.mocked(developerDirWithRedundantFirstLaunch).mockReturnValue(undefined);
  assert.equal((await runSimctl(PRINT_LAUNCH)).stdout, `${SELECTED}||simctl ${SCOPED}\n`);
});

test('the wrapper runs when the caller names its own environment or Xcode', async () => {
  const env = { PATH: process.env.PATH };
  const own = await runSimctl(PRINT_LAUNCH, { env: { ...env, PATH: `${bin}:${env.PATH}` } });
  assert.equal(own.stdout, `${SELECTED}||simctl ${SCOPED}\n`);
  const pinned = await runSimctl(PRINT_LAUNCH, { envOverrides: { DEVELOPER_DIR: '/other' } });
  assert.equal(pinned.stdout, `/other||simctl ${SCOPED}\n`);
  const cleared = await runSimctl(PRINT_LAUNCH, { envOverrides: { DEVELOPER_DIR: undefined } });
  assert.equal(cleared.stdout, `||simctl ${SCOPED}\n`);
});

test('the wrapper runs outside a host scope, where the selection is unknown', async () => {
  const argv = await withCommandExecutorOverride(
    async (cmd, args) => ({ exitCode: 0, stdout: [cmd, ...args].join(' '), stderr: '' }),
    async () => (await createLocalAppleToolProvider().simctl.run(ARGS)).stdout,
  );
  assert.equal(argv, `xcrun simctl ${SCOPED}`);
});

test('a provider that supplies runCommand always receives the xcrun simctl argv', async () => {
  const calls: string[][] = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  await provider.simctl.run(ARGS);
  assert.deepEqual(calls, [['xcrun', 'simctl', ...ARGS]]);
});

test('a failure keeps its stderr, exit code and xcrun as the command', async () => {
  await assert.rejects(runSimctl('echo "Invalid device: sim-1" >&2; exit 148'), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(error.message, 'xcrun exited with code 148');
    assert.equal(error.details?.cmd, 'xcrun');
    assert.equal(error.details?.exitCode, 148);
    assert.equal(error.details?.stderr, 'Invalid device: sim-1\n');
    return true;
  });
});
