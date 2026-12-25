import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';

test('Provider-backed integration daemon command policies gate admission and provider scoping', async () => {
  const adbCalls: string[][] = [];
  let activeRecordingPath: string | undefined;
  let recordingRunning = false;
  const inactiveLeaseMeta = {
    tenantId: 'tenant-a',
    runId: 'run-a',
    leaseId: '0'.repeat(32),
    sessionIsolation: 'tenant' as const,
  };
  const adbProvider: AndroidAdbProvider = {
    exec: async (args) => {
      adbCalls.push([...args]);
      const command = args.join(' ');
      const startedPath = screenRecordingPath(command);
      if (startedPath) {
        activeRecordingPath = startedPath;
        recordingRunning = true;
      }
      if (command === 'shell kill -2 4321' || command === 'shell kill -9 4321') {
        recordingRunning = false;
      }
      return androidAdbResult(args, activeRecordingPath, recordingRunning);
    },
  };

  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        androidAdbProvider: () => adbProvider,
        deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
      }),
    async (daemon) => {
      const devices = await daemon.callCommand(
        'devices',
        [],
        { platform: 'android' },
        { meta: inactiveLeaseMeta },
      );
      assertRpcOk(devices);

      const capabilities = await daemon.callCommand(
        'capabilities',
        [],
        { platform: 'android' },
        { meta: inactiveLeaseMeta },
      );
      const capabilitiesData = assertRpcOk<{
        device?: { id?: unknown; platform?: unknown; kind?: unknown };
        availableCommands?: string[];
      }>(capabilities);
      assert.equal(capabilitiesData.device?.id, PROVIDER_SCENARIO_ANDROID.id);
      assert.equal(capabilitiesData.device?.platform, 'android');
      assert.equal(capabilitiesData.device?.kind, 'emulator');
      assert.ok(Array.isArray(capabilitiesData.availableCommands));
      assert.ok(capabilitiesData.availableCommands.includes('open'));
      assert.ok(capabilitiesData.availableCommands.includes('press'));

      const blockedSnapshot = await daemon.callCommand(
        'snapshot',
        [],
        { platform: 'android' },
        { meta: inactiveLeaseMeta },
      );
      assertRpcError(blockedSnapshot, 401, 'UNAUTHORIZED', /Lease is not active/);

      const recordStart = await daemon.callCommand('record', ['start', '/tmp/policy-record.mp4'], {
        recordingScope: 'device',
      });
      assertRpcOk(recordStart);
      assert.ok(
        adbCalls.some((args) => isAndroidScreenrecordStartCommand(args.join(' '))),
        JSON.stringify(adbCalls),
      );
    },
  );
  assert.ok(adbCalls.some((args) => args.join(' ') === 'shell kill -2 4321'));
  assert.ok(!adbCalls.some((args) => args.join(' ') === 'shell kill -9 4321'));
}, 15_000);

function androidAdbResult(
  args: readonly string[],
  activeRecordingPath: string | undefined,
  recordingRunning: boolean,
): AdbResult {
  const command = args.join(' ');
  return (
    deviceStatusResponse(command) ??
    recordingManifestResponse(command) ??
    screenRecordingProcessResponse(command, activeRecordingPath, recordingRunning) ??
    recordingArtifactResponse(command, activeRecordingPath) ??
    adbResult()
  );
}

type AdbResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

function adbResult(stdout = '', exitCode = 0): AdbResult {
  return { stdout, stderr: '', exitCode };
}

function deviceStatusResponse(command: string): AdbResult | undefined {
  if (command === 'shell getprop sys.boot_completed') {
    return adbResult('1\n');
  }
  if (command === 'shell dumpsys window displays') {
    return adbResult('  Display: mDisplayId=0\n    init=1080x1920 420dpi cur=1080x1920\n');
  }
  return undefined;
}

function recordingManifestResponse(command: string): AdbResult | undefined {
  if (
    command.startsWith('shell test -e ') &&
    command.includes('agent-device-recording-active.json')
  ) {
    return adbResult('', 1);
  }
  if (command.startsWith('shell printf %s ') && command.includes('agent-device-recording-active')) {
    return adbResult();
  }
  return undefined;
}

function screenRecordingProcessResponse(
  command: string,
  activeRecordingPath: string | undefined,
  recordingRunning: boolean,
): AdbResult | undefined {
  if (command === 'shell test -d /proc/4321') {
    return adbResult('', recordingRunning ? 0 : 1);
  }
  if (isAndroidScreenrecordStartCommand(command)) {
    return adbResult('agent-device-screenrecord-pid:4321\n');
  }
  if (command === 'shell cat /proc/4321/stat') {
    return recordingRunning ? adbResult(processStat(4321, '424242')) : adbResult('', 1);
  }
  if (command === 'shell cat /proc/4321/cmdline' && activeRecordingPath && recordingRunning) {
    return adbResult(`screenrecord\u0000--bit-rate\u00008000000\u0000${activeRecordingPath}\u0000`);
  }
  if (command === 'shell ps -o pid= -p 4321') {
    return adbResult(recordingRunning ? '4321\n' : '');
  }
  return undefined;
}

function recordingArtifactResponse(
  command: string,
  activeRecordingPath: string | undefined,
): AdbResult | undefined {
  if (!activeRecordingPath) return undefined;
  if (command.startsWith('shell test -e ') && command.includes(activeRecordingPath)) {
    return adbResult();
  }
  if (/^shell stat -c %s \/sdcard\/agent-device-recording-\d+\.mp4$/.test(command)) {
    return adbResult('2048\n');
  }
  return undefined;
}

function isAndroidScreenrecordStartCommand(command: string): boolean {
  return screenRecordingPath(command) !== undefined;
}

/**
 * The artifact path of the launch command. The command also captures the recorder's own startup
 * output to a sibling file and answers its pid on a marker line, so a refusal reports the
 * recorder's message and the pid is never confused with the recorder's own output.
 */
function screenRecordingPath(command: string): string | undefined {
  const match = command.match(
    /^shell screenrecord .* (?:'([^']+)'|(\/\S+)) >\/dev\/null 2>'(?:[^']+)' & echo agent-device-screenrecord-pid:\$!$/,
  );
  return match?.[1] ?? match?.[2];
}

function processStat(pid: number, startTime: string): string {
  return `${pid} (screenrecord) S ${Array.from({ length: 18 }, () => '0').join(' ')} ${startTime}\n`;
}
