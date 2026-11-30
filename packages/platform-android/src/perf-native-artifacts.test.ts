import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';
import { cleanupAndroidNativePerfSession } from './perf-native-artifacts.ts';
import type { AndroidNativePerfSession } from './perf-native-types.ts';

const capture: AndroidNativePerfSession = {
  type: 'trace',
  kind: 'perfetto',
  packageName: 'com.example.app',
  appPid: '101',
  profilerPid: '202',
  remotePath: '/data/misc/perfetto-traces/owned.trace',
  outPath: '/tmp/owned.trace',
  startedAt: 1,
  state: 'running',
};

test.skipIf(process.platform === 'win32').each([
  { initialPath: 'foreign.trace', state: 'S', signals: [] },
  { initialPath: 'junk\n-o\n' + capture.remotePath, state: 'S', signals: [] },
  { initialPath: '', state: 'Z', signals: [] },
  { initialPath: capture.remotePath, state: 'S', signals: ['-INT'] },
])('checks profiler ownership before each signal for $initialPath', async (scenario) => {
  const cwd = mkdtempForTestSync('android-perf-stop-');
  const proc = path.join(cwd, capture.profilerPid);
  fs.mkdirSync(proc);
  fs.writeFileSync(
    path.join(proc, 'stat'),
    `${capture.profilerPid} (name with ) space) ${scenario.state} 1`,
  );
  fs.writeFileSync(
    path.join(proc, 'cmdline'),
    ['perfetto', '-o', scenario.initialPath, ''].join('\0'),
  );
  const removed: string[] = [];
  const signals: string[] = [];
  const cleanup = cleanupAndroidNativePerfSession(ANDROID_EMULATOR, capture, {
    adb: async (args) => {
      if (args[1] === 'rm') {
        removed.push(args[3]!);
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      const script = args[1]!.replaceAll('/proc/', './');
      const shim = [
        'sleep() { :; }',
        String.raw`kill() { echo "$1"; printf 'perfetto\0-o\0foreign.trace\0' > "$2/cmdline"; }`,
      ].join('\n');
      const result = spawnSync('/bin/sh', ['-c', `${shim}\n${script}`], { cwd, encoding: 'utf8' });
      if (result.error) throw result.error;
      signals.push(...result.stdout.trim().split('\n').filter(Boolean));
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
    },
  });
  if (scenario.state === 'Z') await cleanup;
  else await expect(cleanup).rejects.toThrow();
  expect(signals).toEqual(scenario.signals);
  expect(removed).toEqual(scenario.state === 'Z' ? [capture.remotePath] : []);
});

test('retains cleanup failure when the remote artifact cannot be removed', async () => {
  await expect(
    cleanupAndroidNativePerfSession(
      ANDROID_EMULATOR,
      { ...capture, state: 'stopped' },
      {
        adb: async () => ({ stdout: '', stderr: 'read-only', exitCode: 1 }),
      },
    ),
  ).rejects.toThrow('artifact cleanup failed');
});
