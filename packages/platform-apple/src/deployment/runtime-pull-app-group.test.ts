import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTest } from '@agent-device/test-kit';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { createAppleAppDeploymentOperations } from './runtime.ts';

function appleDevice(overrides: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    platform: 'apple',
    appleOs: 'ios',
    id: 'apple-pull-device',
    name: 'Apple',
    kind: 'simulator',
    target: 'mobile',
    booted: true,
    ...overrides,
  };
}

function makeHost(): PlatformRuntimeHost {
  return {
    hostEnvironment: { env: {} },
  } as unknown as PlatformRuntimeHost;
}

test('pullAppGroupFile verifies App Group membership on physical iOS devices before copying', async () => {
  const tempDir = await mkdtempForTest('apple-pull-membership-');
  const device = appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' });
  const operations = createAppleAppDeploymentOperations({
    host: makeHost(),
    device,
    signal: new AbortController().signal,
  });
  const outPath = path.join(tempDir, 'state.json');

  const unusedRun = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  await withAppleToolProvider(createLocalAppleToolProvider({ runCommand: unusedRun }), async () => {
    await expect(
      operations.pullAppGroupFile!({
        appGroup: 'group.com.example.shared',
        remotePath: 'Library/state.json',
        outPath,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });
  expect(unusedRun).not.toHaveBeenCalled();

  const cases: Array<{ name: string; payload: unknown; expectedCode: string }> = [
    { name: 'missing app', payload: { result: { apps: [] } }, expectedCode: 'APP_NOT_INSTALLED' },
    {
      name: 'inaccessible container',
      payload: {
        result: {
          apps: [
            {
              bundleIdentifier: 'com.example.a',
              containerAccessible: false,
              appGroupIdentifiers: ['group.com.example.shared'],
            },
          ],
        },
      },
      expectedCode: 'INVALID_ARGS',
    },
    {
      name: 'absent appGroupIdentifiers',
      payload: {
        result: { apps: [{ bundleIdentifier: 'com.example.a', containerAccessible: true }] },
      },
      expectedCode: 'COMMAND_FAILED',
    },
    {
      name: 'non-member group',
      payload: {
        result: {
          apps: [
            {
              bundleIdentifier: 'com.example.a',
              containerAccessible: true,
              appGroupIdentifiers: ['group.com.example.other'],
            },
          ],
        },
      },
      expectedCode: 'INVALID_ARGS',
    },
  ];
  for (const scenario of cases) {
    const calls: string[][] = [];
    const runCommand = vi.fn(async (_cmd: string, args: readonly string[]) => {
      calls.push([...args]);
      const jsonIdx = args.indexOf('--json-output');
      if (jsonIdx >= 0) {
        await writeFile(args[jsonIdx + 1]!, JSON.stringify(scenario.payload));
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await withAppleToolProvider(createLocalAppleToolProvider({ runCommand }), async () => {
      await expect(
        operations.pullAppGroupFile!({
          appGroup: 'group.com.example.shared',
          remotePath: 'Library/state.json',
          outPath,
          appBundleId: 'com.example.a',
        }),
      ).rejects.toMatchObject({ code: scenario.expectedCode });
    });
    expect(calls, scenario.name).toHaveLength(1);
    expect(calls[0]).toContain('--include-app-group-identifiers');
    expect(calls[0]).toContain('--bundle-id');
    expect(calls[0]).toContain('com.example.a');
  }

  const validCalls: string[][] = [];
  const validRun = vi.fn(async (_cmd: string, args: readonly string[]) => {
    validCalls.push([...args]);
    const jsonIdx = args.indexOf('--json-output');
    if (jsonIdx >= 0) {
      await writeFile(
        args[jsonIdx + 1]!,
        JSON.stringify({
          result: {
            apps: [
              {
                bundleIdentifier: 'com.example.a',
                containerAccessible: true,
                appGroupIdentifiers: ['group.com.example.shared'],
              },
            ],
          },
        }),
      );
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await withAppleToolProvider(createLocalAppleToolProvider({ runCommand: validRun }), async () => {
    await operations.pullAppGroupFile!({
      appGroup: 'group.com.example.shared',
      remotePath: 'Library/state.json',
      outPath,
      appBundleId: 'com.example.a',
    });
  });
  expect(validCalls).toHaveLength(2);
  expect(validCalls[0]?.slice(0, 4)).toEqual(['devicectl', 'device', 'info', 'apps']);
  expect(validCalls[1]?.slice(0, 4)).toEqual(['devicectl', 'device', 'copy', 'from']);
  expect(validCalls[1]).toContain('appGroupDataContainer');
  expect(validCalls[1]).toContain('group.com.example.shared');
});

test.each([
  [
    'of a missing file names the path',
    'ERROR: Failed to retrieve the file node for Library/missing.json (com.apple.dt.CoreDeviceError error 7000 (0x1B58))',
    { domain: 'com.apple.dt.CoreDeviceError', code: 7000 },
    /^That file may not exist(?!.*debug crashes).*path/,
  ],
  ['from a locked phone says to unlock it', 'The device is locked.', undefined, /^Unlock/],
])('a failed App Group pull %s', async (_name, stderr, error, hint) => {
  const tempDir = await mkdtempForTest('apple-pull-missing-');
  const operations = createAppleAppDeploymentOperations({
    host: makeHost(),
    device: appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    signal: new AbortController().signal,
  });
  const app = {
    bundleIdentifier: 'com.example.a',
    containerAccessible: true,
    appGroupIdentifiers: ['group.com.example.shared'],
  };
  const runCommand = async (_cmd: string, args: readonly string[]) => {
    const copying = args.includes('copy');
    const payload = copying ? { error } : { result: { apps: [app] } };
    await writeFile(args[args.indexOf('--json-output') + 1]!, JSON.stringify(payload));
    return copying ? { stdout: '', stderr, exitCode: 1 } : { stdout: '', stderr: '', exitCode: 0 };
  };

  await withAppleToolProvider(createLocalAppleToolProvider({ runCommand }), async () => {
    await expect(
      operations.pullAppGroupFile!({
        appGroup: 'group.com.example.shared',
        remotePath: 'Library/missing.json',
        outPath: path.join(tempDir, 'missing.json'),
        appBundleId: 'com.example.a',
      }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      message: expect.stringContaining(stderr),
      details: { hint: expect.stringMatching(hint) },
    });
  });
});

test.each(['app', 'data', 'groups', 'group.', 'group.com.example..bad', 'com.example.app'])(
  'pullAppGroupFile rejects non-App-Group identifier %s on simulator and physical device',
  async (appGroup) => {
    const toolRun = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    for (const device of [
      appleDevice(),
      appleDevice({ kind: 'device', iosPhysicalDeviceBackend: 'coredevice' }),
    ]) {
      const operations = createAppleAppDeploymentOperations({
        host: makeHost(),
        device,
        signal: new AbortController().signal,
      });
      await withAppleToolProvider(
        createLocalAppleToolProvider({
          simctl: { run: toolRun },
          runCommand: toolRun,
        }),
        async () => {
          await expect(
            operations.pullAppGroupFile!({
              appGroup,
              remotePath: 'Library/state.json',
              outPath: '/tmp/unused.json',
              appBundleId: 'com.example.a',
            }),
          ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
        },
      );
    }
    expect(toolRun).not.toHaveBeenCalled();
  },
);
