import { expect, test } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { IOS_TEST_SIMULATOR, IOS_TEST_DEVICE } from '../core/__tests__/apple-core-stub-helpers.ts';
import { launchVoiceApp, forgetVoiceApp, voiceDirectory } from './voice-launch.ts';
import { injectMicrophone } from './microphone.ts';

test('refuses system apps and physical devices before running any tools', async () => {
  await expect(launchVoiceApp(IOS_TEST_SIMULATOR, 'com.apple.Preferences', [])).rejects.toThrow(
    'test app',
  );
  await expect(launchVoiceApp(IOS_TEST_DEVICE, 'org.example.test', [])).rejects.toThrow('test app');
});

test.each(['speech', 'wav', 'abort'])(
  'local voice %s waits for the selected app and cleans up',
  async (mode) => {
    const device = { ...IOS_TEST_SIMULATOR, simulatorSetPath: '/custom' };
    const bundle = 'org.example.test';
    let route = '';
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
          expect(options!.envOverrides!.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBe(
            join(route, 'Microphone.dylib'),
          );
          writeFileSync(join(route, 'ready'), '');
        } else if (cmd === '/usr/bin/afconvert') {
          if (mode === 'wav') expect(readFileSync(args.at(-2)!, 'utf8')).toBe('abc');
          const wav = Buffer.alloc(46);
          wav.write('RIFF');
          wav.write('WAVEfmt ', 8);
          wav.writeUInt32LE(16, 16);
          wav.writeUInt16LE(1, 20);
          wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(48000, 24);
          wav.writeUInt16LE(16, 34);
          wav.write('data', 36);
          wav.writeUInt32LE(2, 40);
          wav.writeInt16LE(123, 44);
          writeFileSync(args.at(-1)!, wav);
        } else if (cmd === 'xcrun') {
          expect(args).toContain('clang');
          expect(
            args.some((arg) => arg.endsWith('apple/voice/microphone.c') && existsSync(arg)),
          ).toBe(true);
        } else if (cmd === '/usr/bin/say') {
          expect(mode).not.toBe('wav');
          expect(readFileSync(args[1]!, 'utf8')).toBe('hello');
        } else expect(['/usr/bin/uname', '/usr/bin/codesign']).toContain(cmd);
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
          mode === 'wav'
            ? { audioBase64: 'YWJj', appBundleId: bundle }
            : { text: 'hello', appBundleId: bundle },
          controller.signal,
        );
        for (let i = 0; i < 100 && !existsSync(input); i++) await wait(10);
        const request = readFileSync(input);
        expect(request.readInt16LE(32)).toBe(123);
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
