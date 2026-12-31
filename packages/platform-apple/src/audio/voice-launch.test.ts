import { beforeEach, expect, test, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { IOS_TEST_SIMULATOR } from '../core/__tests__/apple-core-stub-helpers.ts';
import { launchVoiceApp, forgetVoiceApp, voiceDirectory } from './voice-launch.ts';
import { openIosApp } from '../core/app-launch.ts';
import { prepareIosSimulatorKeyboardIntros } from '../core/ios-simulator-keyboard.ts';
import { withFakeAppleTool } from '../__tests__/fake-apple-tool.ts';
import { injectMicrophone, singlePlayWav } from './microphone.ts';

let home: string;
beforeEach(() => {
  home = mkdtempForTestSync('mic-test-');
});
vi.mock('@agent-device/host-kit/host-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/host-file')>()),
  hostHomeDirectory: () => home,
}));
vi.mock('../native-build/toolchain-identity.ts', () => ({
  COLD_TOOLCHAIN_PROBE_TIMEOUT_MS: 30000,
  readHostToolchainIdentity: async () => ({ architecture: 'arm64', xcode: 'test' }),
}));
vi.mock('../core/simulator.ts', () => ({ ensureBootedSimulator: vi.fn() }));
vi.mock('../core/ios-simulator-keyboard.ts', () => ({
  prepareIosSimulatorKeyboardIntros: vi.fn(),
}));

test('refuses system apps before running any tools', async () => {
  await withFakeAppleTool(
    () => '',
    async ({ calls }) => {
      await expect(launchVoiceApp(IOS_TEST_SIMULATOR, 'com.apple.Preferences', [])).rejects.toThrow(
        'test app',
      );
      expect(calls).toHaveLength(0);
    },
  );
});

test.each([
  { url: 'https://example.org', terminateRunningApp: true },
  { url: 'demo://home', launchArgs: ['--new'] },
  { launchArgs: ['--new'] },
  { voice: true },
])('voice preparation and route cleanup on restart with %j', async (restart) => {
  const device = IOS_TEST_SIMULATOR;
  const appBundleId = 'org.example.test';
  let route = '';
  let accessibilityPrepared = false;
  vi.mocked(prepareIosSimulatorKeyboardIntros).mockClear();
  const provider = createLocalAppleToolProvider({
    runCommand: async (_cmd, args, options) => {
      if (args.includes('clang')) writeFileSync(args.at(-1)!, 'test helper');
      if (args.includes('ApplicationAccessibilityEnabled')) accessibilityPrepared = true;
      if (args.includes('launch')) {
        if (route) {
          expect(args).toContain('--terminate-running-process');
          expect(voiceDirectory(device, appBundleId)).toBeUndefined();
          if ('voice' in restart) throw new Error('relaunch failed');
        } else {
          expect(prepareIosSimulatorKeyboardIntros).toHaveBeenCalledWith(device);
          expect(accessibilityPrepared).toBe(true);
          route = options!.envOverrides!.SIMCTL_CHILD_AGENT_DEVICE_VOICE_DIR!;
          writeFileSync(join(route, 'ready'), '');
        }
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  await withAppleToolProvider(provider, async () => {
    try {
      await openIosApp(device, appBundleId, { appBundleId, voice: true });
      expect(voiceDirectory(device, appBundleId)).toBe(route);
      const opened = openIosApp(device, appBundleId, { appBundleId, ...restart });
      if ('voice' in restart) await expect(opened).rejects.toThrow('relaunch failed');
      else await opened;
      expect(voiceDirectory(device, appBundleId)).toBeUndefined();
      expect(existsSync(route)).toBe(false);
    } finally {
      await forgetVoiceApp(device, appBundleId);
    }
  });
});

test.each(['wav', 'abort'])(
  'local voice %s waits for the selected app and cleans up',
  async (mode) => {
    const device = { ...IOS_TEST_SIMULATOR, simulatorSetPath: '/custom' };
    const bundle = 'org.example.test';
    let route = '';
    const clip = join(home, 'test tone.wav');
    writeFileSync(clip, 'abc');
    const controller = new AbortController();
    const provider = createLocalAppleToolProvider({
      runCommand: async (cmd, args, options) => {
        if (cmd === 'xcrun' && args[0] === 'simctl') {
          expect(args).toEqual([
            'simctl',
            '--set',
            '/custom',
            'launch',
            '--terminate-running-process',
            'sim-1',
            bundle,
            '--test',
          ]);
          route = options!.envOverrides!.SIMCTL_CHILD_AGENT_DEVICE_VOICE_DIR!;
          expect(options!.envOverrides!.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toEqual(
            expect.stringContaining(join(home, '.agent-device', 'microphone')),
          );
          writeFileSync(join(route, 'ready'), '');
        } else if (cmd === '/usr/bin/afconvert') {
          expect(args.at(-2)).toBe(clip);
          writeFileSync(args.at(-1)!, sampleWav());
        } else if (cmd === 'xcrun') {
          writeFileSync(args.at(-1)!, 'test helper');
          expect(args).toContain('clang');
          expect(
            args.some((arg) => arg.endsWith('apple/voice/microphone.c') && existsSync(arg)),
          ).toBe(true);
        } else expect(cmd).toBe('/usr/bin/codesign');
        return { stdout: 'arm64', stderr: '', exitCode: 0 };
      },
    });
    await withAppleToolProvider(provider, async () => {
      await launchVoiceApp(device, bundle, ['--test']);
      try {
        expect(voiceDirectory(device, bundle)).toBe(route);
        expect(voiceDirectory(IOS_TEST_SIMULATOR, bundle)).toBeUndefined();
        const input = join(route, 'input');
        const action = injectMicrophone(
          device,
          { path: clip, appBundleId: bundle },
          controller.signal,
        );
        for (let i = 0; i < 100 && !existsSync(input); i++) await wait(10);
        const request = readFileSync(input);
        expect(request.readInt16LE(32)).toBe(1234);
        const ack = join(route, request.toString('ascii', 0, 32));
        if (mode === 'abort') {
          controller.abort();
          await expect(action).rejects.toThrow(/abort/i);
        } else {
          writeFileSync(ack, '');
          await action;
        }
        expect(existsSync(input) || existsSync(ack)).toBe(false);
      } finally {
        await forgetVoiceApp(device, bundle);
      }
      expect(existsSync(route)).toBe(false);
    });
  },
);

test('two launches share a signed helper but use separate audio directories', async () => {
  const device = IOS_TEST_SIMULATOR;
  const bundle = 'org.example.cache';
  const routes = new Set<string>();
  const builds: string[] = [];
  const provider = createLocalAppleToolProvider({
    runCommand: async (cmd, args, options) => {
      if (args.includes('clang')) {
        builds.push('compile');
        writeFileSync(args.at(-1)!, 'binary');
      } else if (cmd === '/usr/bin/codesign') builds.push('sign');
      else {
        const env = options!.envOverrides!;
        expect(readFileSync(env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES!, 'utf8')).toBe('binary');
        const dir = env.SIMCTL_CHILD_AGENT_DEVICE_VOICE_DIR!;
        routes.add(dir);
        writeFileSync(join(dir, 'ready'), '');
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  await withAppleToolProvider(provider, async () => {
    try {
      await launchVoiceApp(device, bundle, []);
      await launchVoiceApp(device, bundle, []);
      expect(builds).toEqual(['compile', 'sign']);
      expect(routes.size).toBe(2);
    } finally {
      await forgetVoiceApp(device, bundle);
    }
  });
});

function sampleWav() {
  const b = Buffer.alloc(56);
  b.write('RIFF');
  b.writeUInt32LE(48, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('JUNK', 36);
  b.writeUInt32LE(1, 40);
  b.write('data', 46);
  b.writeUInt32LE(2, 50);
  b.writeInt16LE(1234, 54);
  return b;
}
test('extracts mono PCM after odd RIFF chunks', () => {
  const { pcm, ms } = singlePlayWav(sampleWav());
  expect(ms).toBe(1);
  expect(pcm.length).toBe(2);
  expect(pcm.readInt16LE(0)).toBe(1234);
  const wrongRate = sampleWav();
  wrongRate.writeUInt32LE(44100, 24);
  expect(() => singlePlayWav(wrongRate)).toThrow();
  expect(() => singlePlayWav(sampleWav().subarray(0, 55))).toThrow();
});

test('canceling open --voice during compilation never restarts the app', async () => {
  const controller = new AbortController();
  const bundle = 'org.example.cancel';
  let buildSignal: AbortSignal | undefined;
  const provider = createLocalAppleToolProvider({
    runCommand: async (_cmd, args, options) => {
      if (args.includes('clang')) {
        buildSignal = options?.signal;
        controller.abort();
        writeFileSync(args.at(-1)!, 'test helper');
      }
      if (args.includes('launch')) throw new Error('App restarted after cancellation');
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  await withAppleToolProvider(provider, async () => {
    const open = openIosApp(IOS_TEST_SIMULATOR, bundle, {
      appBundleId: bundle,
      voice: true,
      runnerOptions: { signal: controller.signal },
    });
    await expect(open).rejects.toMatchObject({ name: 'AbortError' });
    expect(buildSignal?.aborted).toBe(true);
    expect(voiceDirectory(IOS_TEST_SIMULATOR, bundle)).toBeUndefined();
  });
});
