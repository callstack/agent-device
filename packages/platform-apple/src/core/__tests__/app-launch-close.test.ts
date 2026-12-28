import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';

import { test } from 'vitest';

import { IOS_DEVICE, IOS_SIMULATOR } from '../../__tests__/device-fixtures.ts';
import { withFakeAppleTool, type FakeAppleToolResponse } from '../../__tests__/fake-apple-tool.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { closeIosApp, openIosApp } from '../app-launch.ts';
import { markSimulatorBooted, wasSimulatorRecentlyObservedBooted } from '../simulator.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';

const APP_BUNDLE_ID = 'com.example.demo';
const APP_BUNDLE_URL = 'file:///private/var/containers/Bundle/Application/ABC123/Demo.app/';

test('closeIosApp terminates a physical iOS app by its resolved process ID', async () => {
  const calls: string[][] = [];
  const provider = createLocalAppleToolProvider({
    devicectl: {
      run: async (args) => {
        calls.push(args);
        if (args.slice(0, 4).join(' ') === 'device info apps --device') {
          await writeJsonOutput(args, {
            result: {
              apps: [{ bundleIdentifier: APP_BUNDLE_ID, name: 'Demo', url: APP_BUNDLE_URL }],
            },
          });
        } else if (args.slice(0, 4).join(' ') === 'device info processes --device') {
          await writeJsonOutput(args, {
            result: {
              runningProcesses: [
                {
                  executable: `${APP_BUNDLE_URL}PlugIns/Share.appex/Share`,
                  processIdentifier: 422,
                },
                {
                  executable: `${APP_BUNDLE_URL}Demo`,
                  processIdentifier: 421,
                },
              ],
            },
          });
        } else if (args.includes('terminate')) {
          await writeJsonOutput(args, { info: { outcome: 'success' } });
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });

  await withAppleToolProvider(provider, async () => {
    await closeIosApp(IOS_DEVICE, APP_BUNDLE_ID, undefined, process.env);
  });

  const terminateCall = calls.at(-1);
  assert.deepEqual(terminateCall?.slice(0, 8), [
    'device',
    'process',
    'terminate',
    '--device',
    IOS_DEVICE.id,
    '--pid',
    '421',
    '--kill',
  ]);
  assert.equal(terminateCall?.includes('--json-output'), true);
  assert.equal(terminateCall?.includes(APP_BUNDLE_ID), false);
});

test('closeIosApp tolerates the process exiting after PID resolution', async () => {
  await withAppleToolProvider(createTerminateFailureProvider(3), async () => {
    await closeIosApp(IOS_DEVICE, APP_BUNDLE_ID, undefined, process.env);
  });
});

test('closeIosApp preserves termination failures other than an exited process', async () => {
  await assert.rejects(
    () =>
      withAppleToolProvider(createTerminateFailureProvider(1), async () => {
        await closeIosApp(IOS_DEVICE, APP_BUNDLE_ID, undefined, process.env);
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Failed to terminate iOS app');
      return true;
    },
  );
});

test('closeIosApp reports the required devicectl process-list API', async () => {
  const provider = createLocalAppleToolProvider({
    devicectl: {
      run: async (args) => {
        if (args.slice(0, 4).join(' ') === 'device info apps --device') {
          await writeJsonOutput(args, {
            result: {
              apps: [{ bundleIdentifier: APP_BUNDLE_ID, name: 'Demo', url: APP_BUNDLE_URL }],
            },
          });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return {
          exitCode: 64,
          stdout: '',
          stderr: "Error: Unknown subcommand 'processes'",
        };
      },
    },
  });

  await assert.rejects(
    () =>
      withAppleToolProvider(provider, async () => {
        await closeIosApp(IOS_DEVICE, APP_BUNDLE_ID, undefined, process.env);
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Failed to list iOS processes');
      assert.match(String(error.details?.hint), /devicectl device info processes/);
      assert.match(String(error.details?.stderr), /Unknown subcommand 'processes'/);
      return true;
    },
  );
});

test('closeIosApp fails closed when devicectl changes the process-list response shape', async () => {
  const calls: string[][] = [];
  const provider = createLocalAppleToolProvider({
    devicectl: {
      run: async (args) => {
        calls.push(args);
        if (args.slice(0, 4).join(' ') === 'device info apps --device') {
          await writeJsonOutput(args, {
            result: {
              apps: [{ bundleIdentifier: APP_BUNDLE_ID, name: 'Demo', url: APP_BUNDLE_URL }],
            },
          });
        } else if (args.slice(0, 4).join(' ') === 'device info processes --device') {
          await writeJsonOutput(args, { result: { processes: [] } });
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  });

  await assert.rejects(
    () =>
      withAppleToolProvider(provider, async () => {
        await closeIosApp(IOS_DEVICE, APP_BUNDLE_ID, undefined, process.env);
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Unsupported iOS process list response');
      assert.match(String(error.details?.hint), /JSON runningProcesses/);
      return true;
    },
  );
  assert.equal(
    calls.some((args) => args.includes('terminate')),
    false,
  );
});

test.each(['Shutdown', 'Shutting Down'])(
  'closeIosApp succeeds without booting a simulator in %s',
  async (state) => {
    markSimulatorBooted(IOS_SIMULATOR);

    const commands = await closeOnSimulator([state], TERMINATE_FAILURE);

    assert.deepEqual(commands, ['terminate', 'list']);
    assert.equal(wasSimulatorRecentlyObservedBooted(IOS_SIMULATOR), false);
  },
);

test.for<[string, FakeAppleToolResponse]>([
  ['is Booted', 'Booted'],
  ['fails', { exitCode: 1 }],
  ['throws', new AppError('COMMAND_FAILED', 'xcrun timed out')],
  ['omits the simulator', '{"devices":{}}'],
])(
  'closeIosApp reports a failed terminate without booting when the state listing %s',
  async ([, listing]) => {
    // Shutdown comes second: another listing would lead to a boot.
    const commands: string[] = [];

    await assert.rejects(closeOnSimulator([listing, 'Shutdown'], TERMINATE_FAILURE, commands), {
      message: 'xcrun exited with code 53',
    });
    assert.deepEqual(commands, ['terminate', 'list']);
  },
);

test('closeIosApp terminates the app on a running simulator without a state listing', async () => {
  const commands = await closeOnSimulator(['Booted']);

  assert.deepEqual(commands, ['terminate']);
});

test('openIosApp still boots a shut-down simulator when it terminates the running app', async () => {
  const commands = await runOnSimulator(['Shutdown', 'Booted'], (device) =>
    openIosApp(device, APP_BUNDLE_ID, { url: 'demo://home', terminateRunningApp: true }),
  );

  assert.deepEqual(
    commands.filter((command) => ['boot', 'terminate', 'openurl'].includes(command)),
    ['boot', 'terminate', 'openurl'],
  );
});

const TERMINATE_FAILURE: FakeAppleToolResponse = {
  exitCode: 53,
  stderr: 'Error returned in reply from CoreSimulatorService: Connection interrupted',
};

async function closeOnSimulator(
  listings: FakeAppleToolResponse[],
  terminate: FakeAppleToolResponse = '',
  commands: string[] = [],
): Promise<string[]> {
  return await runOnSimulator(
    listings,
    (device) => closeIosApp(device, APP_BUNDLE_ID, undefined, process.env),
    terminate,
    commands,
  );
}

/** Answers each state listing in turn, the last one repeatedly, and collects the commands that ran. */
async function runOnSimulator(
  listings: FakeAppleToolResponse[],
  run: (device: DeviceInfo) => Promise<unknown>,
  terminate: FakeAppleToolResponse = '',
  commands: string[] = [],
): Promise<string[]> {
  const pending = [...listings];
  return await withFakeAppleTool(
    (args) => {
      const [tool = '', subcommand = ''] = args;
      commands.push(tool === 'simctl' ? subcommand : tool);
      if (args[1] === 'terminate') return terminate;
      if (args[1] !== 'list') return '';
      const listing = pending.length > 1 ? pending.shift() : pending[0];
      if (typeof listing !== 'string' || listing.startsWith('{')) return listing;
      return JSON.stringify({ devices: { ios: [{ udid: IOS_SIMULATOR.id, state: listing }] } });
    },
    async ({ device }) => {
      await run(device);
      return commands;
    },
    { device: IOS_SIMULATOR },
  );
}

async function writeJsonOutput(args: string[], payload: unknown): Promise<void> {
  const outputIndex = args.indexOf('--json-output');
  const outputPath = args[outputIndex + 1];
  assert.ok(outputPath);
  await fs.writeFile(outputPath, JSON.stringify(payload), 'utf8');
}

function createTerminateFailureProvider(underlyingCode: number) {
  return createLocalAppleToolProvider({
    devicectl: {
      run: async (args) => {
        if (args.slice(0, 4).join(' ') === 'device info apps --device') {
          await writeJsonOutput(args, {
            result: {
              apps: [{ bundleIdentifier: APP_BUNDLE_ID, name: 'Demo', url: APP_BUNDLE_URL }],
            },
          });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args.slice(0, 4).join(' ') === 'device info processes --device') {
          await writeJsonOutput(args, {
            result: {
              runningProcesses: [{ executable: `${APP_BUNDLE_URL}Demo`, processIdentifier: 421 }],
            },
          });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        await writeJsonOutput(args, {
          error: {
            userInfo: {
              NSUnderlyingError: {
                error: { code: underlyingCode, domain: 'NSPOSIXErrorDomain' },
              },
            },
          },
        });
        return { exitCode: 1, stdout: '', stderr: 'Process termination failed.' };
      },
    },
  });
}
