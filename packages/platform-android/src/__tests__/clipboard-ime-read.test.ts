import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { bindAndroidAdbHostStub } from '../adb-host.fixtures.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import type { AndroidAdbExecutor, AndroidAdbProvider } from '../adb-transport.ts';
import { readAndroidClipboardText } from '../device-input-state.ts';
import type { AndroidImeHelperArtifact, AndroidImeHelperManifest } from '../helper-artifacts.ts';
import { bindAndroidImeTestHost } from '../ime-host.fixtures.ts';
import {
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
} from '../ime-state.ts';

// #2685: the test IME is the route that satisfies Android 10's clipboard focus/IME gate, so a read
// goes to the running helper over its broadcast channel — and only when this device's ownership
// entry already says the helper is active. A read never activates the IME to answer itself.

const DEVICE: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};
const HELPER_SERVICE = 'com.callstack.agentdevice.imehelper/.TestInputMethodService';
const HELPER_PACKAGE = 'com.callstack.agentdevice.imehelper';
const READ_ACTION = 'com.callstack.agentdevice.imehelper.ACTION_READ_CLIPBOARD_B64';

/**
 * The fixture helper, as a provider supplies it on the adb provider. A scenario that predates the
 * read action sets `clipboardRead` false, the declaration the packaging script writes for one.
 */
function helperArtifact(options: { clipboardRead?: boolean } = {}): AndroidImeHelperArtifact {
  const manifest: AndroidImeHelperManifest = {
    name: 'android-ime-helper',
    version: '0.0.0',
    assetName: 'helper.apk',
    sha256: 'a'.repeat(64),
    packageName: HELPER_PACKAGE,
    versionCode: 2,
    serviceComponent: HELPER_SERVICE,
    broadcastProtocol: 'android-ime-helper-v2',
    clipboardRead: options.clipboardRead ?? true,
  };
  return { apkPath: '/fixture/helper.apk', manifest };
}

function encodedAck(text: string): string {
  return `Broadcast completed: result=1, data="text=${Buffer.from(text, 'utf8').toString('base64')}"\n`;
}

type Scenario = {
  /** What `am broadcast` answers for the read action. */
  broadcast?: (action: string | undefined) => string;
  /** A device whose helper predates the read action. */
  preReadHelper?: boolean;
};

async function readWithProvider(scenario: Scenario, adb: AndroidAdbExecutor): Promise<string> {
  const provider: AndroidAdbProvider = {
    exec: adb,
    imeHelperArtifact: helperArtifact({ clipboardRead: !scenario.preReadHelper }),
  };
  return await withAndroidAdbProvider(provider, { serial: DEVICE.id }, async () => {
    return await readAndroidClipboardText(DEVICE);
  });
}

async function readWithFakeAdb(scenario: Scenario = {}) {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    if (args[1] === 'am' && args[2] === 'broadcast') {
      const action = args[args.indexOf('-a') + 1];
      const stdout = scenario.broadcast?.(action) ?? encodedAck('SECRET-MARKER-42');
      return { exitCode: 0, stdout, stderr: '' };
    }
    throw new Error(`unexpected adb call: ${args.join(' ')}`);
  };
  bindAndroidAdbHostStub();
  const result = await readWithProvider(scenario, adb);
  return { result, calls };
}

afterEach(() => {
  resetAndroidTestImeActivationCacheForTests();
});

function rejectsAppError(pending: Promise<unknown>): Promise<AppError> {
  return pending.then(
    () => assert.fail('expected the clipboard read to reject'),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      return error;
    },
  );
}

test('the active test IME answers the clipboard read with its primary-clip text', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const { result } = await readWithFakeAdb();
  assert.equal(result, 'SECRET-MARKER-42');
});

test('a read broadcast reaches the helper as the package-scoped clipboard action', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const { calls } = await readWithFakeAdb({ broadcast: () => encodedAck('ok') });
  assert.equal(calls.length, 1, 'a read issues exactly one adb call');
  const args = calls[0]!;
  assert.deepEqual(args.slice(0, 6), ['shell', 'am', 'broadcast', '-p', HELPER_PACKAGE, '-a']);
  assert.equal(args[6], READ_ACTION);
  assert.ok(args.includes('android-ime-helper-v2'));
});

test('a genuinely empty clipboard is the answer, never a refusal', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const { result } = await readWithFakeAdb({ broadcast: () => encodedAck('') });
  assert.equal(result, '');
});

test('a read with no input connection refuses as android_clipboard_read_no_connection', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const error = await rejectsAppError(
    readWithFakeAdb({
      broadcast: () => 'Broadcast completed: result=3, data="no-input-connection"\n',
    }),
  );
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  const details = error.details as { reason?: unknown; hint?: unknown };
  assert.equal(details.reason, 'android_clipboard_read_no_connection');
  assert.match(String(details.hint), /input focus/i);
});

test('a helper without the read action refuses as android_clipboard_read_route_unavailable', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const error = await rejectsAppError(
    readWithFakeAdb({
      broadcast: () => 'Broadcast completed: result=4, data="unknown-action"\n',
    }),
  );
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  const details = error.details as { reason?: unknown; hint?: unknown };
  assert.equal(details.reason, 'android_clipboard_read_route_unavailable');
  assert.match(String(details.hint), /test IME/i);
});

test('a helper artifact that predates the read action refuses before broadcasting', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const error = await rejectsAppError(
    readWithProvider({ preReadHelper: true }, async (args) => {
      throw new Error(`a pre-read helper must never receive: ${args.join(' ')}`);
    }),
  );
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  assert.equal(
    (error.details as { reason?: unknown }).reason,
    'android_clipboard_read_route_unavailable',
  );
});

test('an unacknowledged read refuses without claiming clipboard contents', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const error = await rejectsAppError(
    readWithFakeAdb({ broadcast: () => 'Broadcasting: Intent { act=... }\n' }),
  );
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  assert.equal(
    (error.details as { reason?: unknown }).reason,
    'android_clipboard_read_route_unavailable',
  );
});

test('a broadcast transport failure is a command failure, never a refusal relabel', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const error = await rejectsAppError(
    readWithProvider({}, async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'error: device offline',
    })),
  );
  assert.equal(error.code, 'COMMAND_FAILED');
});

test('a device without active IME ownership never reaches the helper', async () => {
  // A host whose every adb surface throws: an ownership refusal must answer before any call.
  bindAndroidImeTestHost();
  const error = await rejectsAppError(readAndroidClipboardText(DEVICE));
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  const details = error.details as { reason?: unknown; hint?: unknown };
  assert.equal(details.reason, 'android_clipboard_read_route_unavailable');
  assert.match(String(details.hint), /--test-ime/i);
});

test('a read answers the primary-clip text itself, not an envelope to unwrap', async () => {
  setAndroidTestImeActiveForTests(DEVICE, true);
  const { result } = await readWithFakeAdb({ broadcast: () => encodedAck('ok') });
  assert.equal(result, 'ok');
});
