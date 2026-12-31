import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  bindTestCommandHost,
  mkdtempForTestSync,
  stubbedAppleDeveloperDir,
} from '@agent-device/test-kit';
import {
  buildAppleRunnerCacheWithoutDevice,
  prepareIosRunner,
  prewarmAppleRunnerCache,
  prewarmIosRunnerSession,
  readRunnerSessionLiveness,
  runAppleRunnerCommand,
} from '../core/runner-client.ts';
import { appleRunnerHost } from '../core/runner-host.ts';
import { setAppleRunnerHostEnvironment } from '../core/runner-owner-state.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';

// Every route into the local runner, composed with the real host binding. Only the process starts are
// replaced, and counted: the mode holds when no route reaches one.

bindTestCommandHost();

const simulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'native-only-boundary',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};
const REFUSAL = {
  code: 'UNSUPPORTED_OPERATION',
  details: { reason: 'native_only_simulator_runner_refused', dispatched: 'no' },
};
const launches: string[] = [];

function setMode(value: string | undefined) {
  setAppleRunnerHostEnvironment({
    env: { ...process.env, AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY: value },
    cwd: process.cwd(),
  });
}

beforeEach(() => {
  const root = mkdtempForTestSync('native-only-boundary-');
  vi.stubEnv('DEVELOPER_DIR', stubbedAppleDeveloperDir());
  vi.stubEnv('AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH', path.join(root, 'derived'));
  vi.stubEnv('AGENT_DEVICE_IOS_RUNNER_LEASE_DIR', path.join(root, 'leases'));
  launches.length = 0;
  for (const name of ['runCmdBackground', 'runCmdStreaming'] as const) {
    vi.spyOn(appleRunnerHost, name).mockImplementation((command: string) => {
      launches.push(command);
      throw new Error('scripted launch failure');
    });
  }
  setMode('1');
});

afterEach(() => {
  setMode(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function withCountedTools<T>(task: () => Promise<T>): Promise<T> {
  return await withCommandExecutorOverride(async (command, args) => {
    // Surface routing can query the lit panel before the runner boundary.
    if (command === 'xcrun') {
      expect(args.slice(0, 7)).toEqual([
        'devicectl',
        'device',
        'info',
        'displays',
        '--device',
        simulator.id,
        '--json-output',
      ]);
    }
    launches.push(command);
    return { exitCode: 0, stdout: '', stderr: '' };
  }, task);
}

test.for([
  ['a read command', () => runAppleRunnerCommand(simulator, { command: 'uptime' })],
  ['a tap', () => runAppleRunnerCommand(simulator, { command: 'tap', x: 1, y: 1 })],
  ['prepare', () => prepareIosRunner(simulator, { healthTimeoutMs: 1_000 })],
  ['a session prewarm', () => prewarmIosRunnerSession(simulator, { propagateError: true })],
  [
    'a session prewarm without a health check',
    () => prewarmIosRunnerSession(simulator, { propagateError: true, healthCheck: false }),
  ],
  ['a cache prewarm', () => prewarmAppleRunnerCache(simulator, { propagateError: true })],
  ['a build with no device', () => buildAppleRunnerCacheWithoutDevice({ timeoutMs: 1_000 })],
] as const)('%s is refused before runner startup', async ([name, run]) => {
  await withCountedTools(async () => {
    await expect(run()).rejects.toMatchObject(REFUSAL);
  });
  expect(launches).toEqual(name === 'a tap' ? ['xcrun'] : []);
  expect(readRunnerSessionLiveness(simulator.id)).toBeNull();
});

test('the default mode still reaches the runner build', async () => {
  setMode(undefined);
  const tools = createLocalAppleToolProvider({
    runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  await withCountedTools(async () => {
    await withAppleToolProvider(tools, async () => {
      const failure = await Promise.resolve(
        prewarmIosRunnerSession(simulator, { propagateError: true, healthCheck: false }),
      ).catch((error: unknown) => error);
      expect(failure).not.toMatchObject(REFUSAL);
    });
  });
  expect(launches).toContain('xcodebuild');
});

test('a provider keeps its own runner for a simulator', async () => {
  const runCommand = vi.fn(async () => ({ uptimeMs: 1 }));
  await withAppleRunnerProvider(
    { hasLiveSession: () => true, runCommand },
    { deviceId: simulator.id },
    async () => {
      await expect(runAppleRunnerCommand(simulator, { command: 'uptime' })).resolves.toEqual({
        uptimeMs: 1,
      });
    },
  );
  expect(runCommand).toHaveBeenCalledOnce();
  expect(launches).toEqual([]);
});
