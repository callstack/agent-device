import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';

import { createAndroidPlatformRuntime } from '../runtime.ts';
import { androidNavigationHost } from '../runtime.fixtures.ts';
import { bindAndroidAdbHostStub } from '../adb-host.fixtures.ts';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import type { AndroidAdbExecutor } from '../adb-transport.ts';
import type { AndroidImeHelperArtifact, AndroidImeHelperManifest } from '../helper-artifacts.ts';
import {
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
} from '../ime-state.ts';

import { AppError, createRequestCanceledError, normalizeError } from '@agent-device/kernel/errors';
import { promises as fs } from 'node:fs';
import {
  probeAndroidClipboardRead,
  readAndroidClipboardText,
  dismissAndroidKeyboard,
  getAndroidKeyboardState,
  getAndroidKeyboardStatusWithAdb,
  readAndroidClipboardWithAdb,
  writeAndroidClipboardWithAdb,
} from '../device-input-state.ts';
import {
  flushDiagnosticsToSessionFile,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { assertRejectsAppError } from './test-utils/app-error.ts';
import { withFakeAdb } from './test-utils/fake-adb.ts';
import { mkdtempForTest } from './test-utils/tmp-dir.ts';

// The fake adb provider installs through the production withAndroidAdbProvider
// scope, so `calls` records device-scoped args without a leading `-s <serial>`.

test('getAndroidKeyboardStatusWithAdb exposes active input method package', async () => {
  const adb: AndroidAdbExecutor = async (args) => {
    assert.deepEqual(args, ['shell', 'dumpsys', 'input_method']);
    return {
      stdout:
        'mInputShown=true mCurMethodId=com.google.android.inputmethod.latin/.LatinIME inputType=0x1',
      stderr: '',
      exitCode: 0,
    };
  };

  await assert.doesNotReject(async () => {
    const state = await getAndroidKeyboardStatusWithAdb(adb);
    assert.deepEqual(state, {
      visible: true,
      inputType: '0x1',
      type: 'text',
      inputMethodPackage: 'com.google.android.inputmethod.latin',
      focusedPackage: undefined,
      focusedResourceId: undefined,
      inputOwner: 'unknown',
      // Visible with no `imeOptions` to read: the keyboard is up, so this read cannot say what its
      // return key does, which is `unknown` rather than a guessed action.
      returnKey: 'unknown',
    });
  });
});

// Each `EditorInfo.IME_ACTION_*` the current editor declares, and the kind `keyboard status`
// reports for it. An unspecified action is the IME's own choice, so it stays `unknown`.
test('getAndroidKeyboardState reports the current editor action as the return key', async () => {
  const cases: readonly [imeOptions: string, returnKey: string][] = [
    ['0x00000002', 'go'],
    ['0x00000003', 'search'],
    ['0x00000004', 'send'],
    ['0x00000005', 'next'],
    ['0x00000006', 'done'],
    ['0x00000007', 'previous'],
    ['0x00000001', 'none'],
    ['0x00000000', 'unknown'],
  ];
  for (const [imeOptions, returnKey] of cases) {
    await withFakeAdb(
      (args) =>
        args.join(' ') === 'shell dumpsys input_method'
          ? [
              'mInputShown=true mIsInputViewShown=true',
              `inputType=0x1 imeOptions=${imeOptions} privateImeOptions=null`,
            ].join('\n')
          : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
      async ({ device }) => {
        const state = await getAndroidKeyboardState(device);
        assert.equal(state.returnKey, returnKey, imeOptions);
        assert.equal(state.returnKeyLabel, undefined, imeOptions);
      },
    );
  }
});

// Action bits beyond `IME_MASK_ACTION` are flags, not action. The only one `keyboard status` reads
// is `IME_FLAG_NO_ENTER_ACTION`, which asks the IME to keep the action off the enter key — so the
// key the user presses is enter, whatever action the editor declared.
test('getAndroidKeyboardState reports enter when the editor withholds the action from the key', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'inputType=0x1 imeOptions=0x60000006',
            'actionLabel=Send Message privateKey=null',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.returnKey, 'enter');
      // The withheld action's own label is not what the key shows, so it is not reported either.
      assert.equal(state.returnKeyLabel, undefined);
    },
  );
});

// An app's `actionLabel` is the wording its key shows. The kind stays the declared action's: the
// label is evidence about the key's wording, not a second claim about what it does.
test('getAndroidKeyboardState reports a custom action label beside its action kind', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'inputType=0x1 imeOptions=0x00000004',
            'actionLabel=Send Message privateKey=null',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.returnKey, 'send');
      assert.equal(state.returnKeyLabel, 'Send Message');
    },
  );
});

// An app's `actionLabel` can hold a comma. Only a comma that opens another `key=value` field ends
// the label, so a label that spells out two actions keeps both words.
test('getAndroidKeyboardState keeps commas inside a custom action label', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'inputType=0x1 imeOptions=0x00000005',
            'actionLabel=Next, then Send privateKey=null',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.returnKey, 'next');
      assert.equal(state.returnKeyLabel, 'Next, then Send');
    },
  );
});

// The other dump shape, where `EditorInfo.toString()` wraps the editor in braces, so the label ends
// at `}` rather than at another named field. A comma inside the label survives there too.
test('getAndroidKeyboardState keeps a comma in an action label a brace-delimited dump carries', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'inputType=0x1 imeOptions=0x00000004',
            'editorInfo=EditorInfo{imeOptions=0x4, actionLabel=Save, now}',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.returnKey, 'send');
      assert.equal(state.returnKeyLabel, 'Save, now');
    },
  );
});

// Closest negative: a hidden keyboard keeps its last editor's attributes in the dump. Nothing is
// being typed into, so no key offers anything, and both fields stay out of the state.
test('getAndroidKeyboardState reports no return key while the keyboard is hidden', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=false mIsInputViewShown=false',
            'inputType=0x1 imeOptions=0x00000003 actionLabel=Go',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, false);
      assert.equal('returnKey' in state, false);
      assert.equal('returnKeyLabel' in state, false);
    },
  );
});

test('getAndroidKeyboardStatusWithAdb classifies tolerated adb failures with actionable hints', async () => {
  // allowFailure regression: the executor returns the nonzero result instead of
  // throwing, so the classified hint must come from the result-to-error path.
  const adb: AndroidAdbExecutor = async () => ({
    stdout: '',
    stderr: 'error: device offline',
    exitCode: 1,
  });

  const error = await getAndroidKeyboardStatusWithAdb(adb).then(
    () => assert.fail('expected the keyboard query to reject'),
    (error: unknown) => error,
  );

  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'COMMAND_FAILED');
  assert.equal(error.details?.adbFailure, 'device_offline');
  assert.equal(error.details?.retriable, true);
  assert.match(String(error.details?.hint), /adb reconnect/i);
});

test('getAndroidKeyboardState reads visibility and input type', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'inputType=0x21 imeOptions=0x12000000 privateImeOptions=null',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, true);
      assert.equal(state.inputType, '0x21');
      assert.equal(state.type, 'email');
    },
  );
});

test('getAndroidKeyboardState reports active IME ownership from dumpsys', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'mCurMethodId=com.samsung.android.honeyboard/.service.HoneyBoardService',
            'mCurAttribute=EditorInfo{packageName=com.samsung.android.honeyboard inputType=0x1 resourceId=com.samsung.android.honeyboard:id/handwriting}',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, true);
      assert.equal(state.inputType, '0x1');
      assert.equal(state.inputMethodPackage, 'com.samsung.android.honeyboard');
      assert.equal(state.focusedPackage, 'com.samsung.android.honeyboard');
      assert.equal(state.focusedResourceId, 'com.samsung.android.honeyboard:id/handwriting');
      assert.equal(state.inputOwner, 'ime');
    },
  );
});

test('getAndroidKeyboardState diagnoses fallback IME ownership classification', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'mCurAttribute=EditorInfo{packageName=com.google.android.inputmethod.latin inputType=0x1 resourceId=com.google.android.inputmethod.latin:id/handwriting}',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const homeDir = await mkdtempForTest('agent-device-diagnostics-home-');
      const previousHome = process.env.HOME;
      let diagnosticsPath: string | null = null;
      try {
        process.env.HOME = homeDir;
        const state = await withDiagnosticsScope({ session: 'keyboard-ime-fallback' }, async () => {
          const keyboardState = await getAndroidKeyboardState(device);
          diagnosticsPath = flushDiagnosticsToSessionFile({ force: true })?.path ?? null;
          return keyboardState;
        });

        assert.equal(state.inputOwner, 'ime');
        assert.ok(diagnosticsPath);
        const diagnostics = await fs.readFile(diagnosticsPath, 'utf8');
        assert.match(diagnostics, /android_input_ownership_fallback/);
        assert.match(diagnostics, /com\.google\.android\.inputmethod\.latin/);
      } finally {
        process.env.HOME = previousHome;
      }
    },
  );
});

test('getAndroidKeyboardState does not treat inputmethod substring as IME ownership', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true mIsInputViewShown=true',
            'mCurAttribute=EditorInfo{packageName=com.example.inputmethodnotes inputType=0x1 resourceId=com.example.inputmethodnotes:id/editor}',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.focusedPackage, 'com.example.inputmethodnotes');
      assert.equal(state.inputOwner, 'app');
    },
  );
});

test('getAndroidKeyboardState falls back to mImeWindowVis flag', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? ['mImeWindowVis=0x1', 'inputType=0x2'].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, true);
      assert.equal(state.inputType, '0x2');
      assert.equal(state.type, 'number');
    },
  );
});

test('getAndroidKeyboardState uses latest visibility value when dumpsys contains duplicates', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=true',
            'mInputShown=false',
            'mIsInputViewShown=false',
            'inputType=0x21',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, false);
      assert.equal(state.inputType, '0x21');
      assert.equal(state.type, 'email');
    },
  );
});

test('getAndroidKeyboardState treats stale input view as hidden when the IME window is hidden', async () => {
  await withFakeAdb(
    (args) =>
      args.join(' ') === 'shell dumpsys input_method'
        ? [
            'mInputShown=false',
            'mDecorViewVisible=false mWindowVisible=false mInShowWindow=false',
            'mIsInputViewShown=true',
            'inputType=0x21',
          ].join('\n')
        : { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 },
    async ({ device }) => {
      const state = await getAndroidKeyboardState(device);
      assert.equal(state.visible, false);
      assert.equal(state.inputType, '0x21');
      assert.equal(state.type, 'email');
    },
  );
});

test('writeAndroidClipboardWithAdb shell-quotes text containing metacharacters', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  await writeAndroidClipboardWithAdb(adb, 'otp; echo pwned');

  assert.deepEqual(calls, [['shell', 'cmd', 'clipboard', 'set', 'text', "'otp; echo pwned'"]]);
});

test('writeAndroidClipboardWithAdb leaves safe text unquoted', async () => {
  const calls: (readonly string[])[] = [];
  const adb: AndroidAdbExecutor = async (args) => {
    calls.push(args);
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  await writeAndroidClipboardWithAdb(adb, 'android-otp');

  assert.deepEqual(calls, [['shell', 'cmd', 'clipboard', 'set', 'text', 'android-otp']]);
});

// A read that ran puts the clipboard's *contents* on stdout, so prose there is evidence only about a
// call that failed. Prose on stderr is about the call whatever the exit status says.
test('readAndroidClipboardWithAdb returns contents that read like an adb refusal', async () => {
  for (const contents of ['Unknown command: clipboard', 'No shell command implementation.']) {
    const adb: AndroidAdbExecutor = async () => ({ stdout: contents, stderr: '', exitCode: 0 });
    assert.equal(await readAndroidClipboardWithAdb(adb), contents);
  }
});

// Android 16 (API 36) answers every `cmd clipboard` call this way, and reading the clean exit as
// execution turned it into `clipboard read` → `text: ""` and `clipboard write` → "Clipboard updated".
test('readAndroidClipboardWithAdb refuses the exit-0 no-implementation answer instead of empty text', async () => {
  const adb: AndroidAdbExecutor = async () => ({
    stdout: '',
    stderr: 'No shell command implementation.',
    exitCode: 0,
  });

  const error = await readAndroidClipboardWithAdb(adb).then(
    () => assert.fail('expected the clipboard read to reject'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  assert.equal(
    (error.details as { reason?: unknown }).reason,
    'android_clipboard_shell_command_unavailable',
  );
});

test('writeAndroidClipboardWithAdb refuses the exit-0 no-implementation answer instead of claiming success', async () => {
  const adb: AndroidAdbExecutor = async () => ({
    stdout: '',
    stderr: 'No shell command implementation.',
    exitCode: 0,
  });

  const error = await writeAndroidClipboardWithAdb(adb, 'android-otp').then(
    () => assert.fail('expected the clipboard write to reject'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'UNSUPPORTED_OPERATION');
  assert.equal(
    (error.details as { reason?: unknown }).reason,
    'android_clipboard_shell_command_unavailable',
  );
});

test('readAndroidClipboardWithAdb still reports a genuine missing shell command', async () => {
  const adb: AndroidAdbExecutor = async () => ({
    stdout: '',
    stderr: 'Unknown command: clipboard',
    exitCode: 255,
  });

  await assertRejectsAppError(() => readAndroidClipboardWithAdb(adb), {
    code: 'UNSUPPORTED_OPERATION',
  });
});

// A failed call that names no missing command stays the transport failure it is: the clipboard read
// must not be relabelled, and the adb evidence has to survive for failure classification.
test('readAndroidClipboardWithAdb reports a non-zero failure that names no missing command', async () => {
  const adb: AndroidAdbExecutor = async () => ({
    stdout: '',
    stderr: 'error: device offline',
    exitCode: 1,
  });

  const error = await readAndroidClipboardWithAdb(adb).then(
    () => assert.fail('expected the clipboard read to reject'),
    (error: unknown) => error,
  );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'COMMAND_FAILED');
  const details = error.details as Record<string, unknown>;
  assert.equal(details.exitCode, 1);
  assert.equal(details.stderr, 'error: device offline');
  assert.equal(details.processExitError, true);
  assert.equal(typeof normalizeError(error).hint, 'string');
});

test('dismissAndroidKeyboard skips keyevent when keyboard is already hidden', async () => {
  await withFakeAdb(
    (args) => {
      const flat = args.join(' ');
      if (flat === 'shell dumpsys input_method') {
        return 'mInputShown=false mIsInputViewShown=false';
      }
      if (flat === 'shell input keyevent 111') {
        return { stderr: 'unexpected keyevent', exitCode: 1 };
      }
      return { stderr: `unexpected args: ${flat}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      const result = await dismissAndroidKeyboard(device);
      assert.equal(result.attempts, 0);
      assert.equal(result.wasVisible, false);
      assert.equal(result.dismissed, false);
      assert.equal(result.visible, false);

      const keyevents = calls.filter((args) => args.join(' ') === 'shell input keyevent 111');
      assert.deepEqual(keyevents, []);
    },
  );
});

test('dismissAndroidKeyboard sends escape keyevent and confirms hidden state', async () => {
  let keyboardHidden = false;
  await withFakeAdb(
    (args) => {
      const flat = args.join(' ');
      if (flat === 'shell dumpsys input_method') {
        // Terminal state immediately after the keyevent: the re-poll observes
        // the dismissed keyboard on its first check.
        return keyboardHidden
          ? 'mInputShown=false mIsInputViewShown=false'
          : ['mInputShown=true mIsInputViewShown=true', 'inputType=0x2'].join('\n');
      }
      if (flat === 'shell input keyevent 111') {
        keyboardHidden = true;
        return '';
      }
      return { stderr: `unexpected args: ${flat}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      const result = await dismissAndroidKeyboard(device);
      assert.equal(result.attempts, 1);
      assert.equal(result.wasVisible, true);
      assert.equal(result.dismissed, true);
      assert.equal(result.visible, false);

      const flat = calls.map((args) => args.join(' '));
      assert.ok(flat.includes('shell dumpsys input_method'), flat.join('; '));
      assert.ok(flat.includes('shell input keyevent 111'), flat.join('; '));
    },
  );
});

test('dismissAndroidKeyboard sends one escape while the keyboard is still hiding', async () => {
  let escapes = 0;
  let readsAfterEscape = 0;
  await withFakeAdb(
    (args) => {
      const flat = args.join(' ');
      if (flat === 'shell dumpsys input_method') {
        if (escapes > 0) readsAfterEscape += 1;
        return readsAfterEscape > 3 ? 'mWindowVisible=false' : 'mWindowVisible=true';
      }
      if (flat === 'shell input keyevent 111') {
        escapes += 1;
        return '';
      }
      return { stderr: `unexpected args: ${flat}`, exitCode: 1 };
    },
    async ({ device }) => {
      const result = await dismissAndroidKeyboard(device);
      assert.equal(result.dismissed, true);
      assert.equal(result.attempts, 1);
      assert.equal(escapes, 1);
    },
  );
});

test('dismissAndroidKeyboard reads again after a slow read that began while the keyboard was hiding', async () => {
  let escapes = 0;
  let readsAfterEscape = 0;
  let clock = Date.now();
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  try {
    await withFakeAdb(
      (args) => {
        const flat = args.join(' ');
        if (flat === 'shell dumpsys input_method') {
          if (escapes === 0) return 'mWindowVisible=true';
          readsAfterEscape += 1;
          clock += 5_000;
          return readsAfterEscape > 1 ? 'mWindowVisible=false' : 'mWindowVisible=true';
        }
        if (flat === 'shell input keyevent 111') {
          escapes += 1;
          return '';
        }
        return { stderr: `unexpected args: ${flat}`, exitCode: 1 };
      },
      async ({ device }) => {
        const result = await dismissAndroidKeyboard(device);
        assert.equal(result.dismissed, true);
        assert.equal(escapes, 1);
      },
    );
  } finally {
    now.mockRestore();
  }
});

test('dismissAndroidKeyboard fails explicitly when non-navigation dismiss does not hide the keyboard', async () => {
  await withFakeAdb(
    (args) => {
      const flat = args.join(' ');
      if (flat === 'shell dumpsys input_method') {
        return ['mInputShown=true mIsInputViewShown=true', 'inputType=0x1'].join('\n');
      }
      if (flat === 'shell input keyevent 111') return '';
      return { stderr: `unexpected args: ${flat}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      await assertRejectsAppError(() => dismissAndroidKeyboard(device), {
        code: 'UNSUPPORTED_OPERATION',
        message: /without back navigation/i,
        // The refusal is typed, so a caller never reads the prose to learn which of the IME refusals it
        // got. `unknown` and not `no`: the escape keyevents above reached the device.
        reason: 'keyboard_dismiss_unavailable',
        dispatched: 'unknown',
      });

      const flat = calls.map((args) => args.join(' '));
      assert.equal(flat.filter((call) => call === 'shell input keyevent 111').length, 1);
      assert.equal(
        flat.some((call) => call === 'shell input keyevent 4'),
        false,
        flat.join('; '),
      );
    },
  );
});

describe('clipboard reads through the Android test IME', () => {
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
      ...options,
    };
    return { apkPath: '/fixture/helper.apk', manifest };
  }

  const settings = ['shell', 'settings', 'get', 'secure', 'default_input_method'];
  const unavailable = {
    code: 'UNSUPPORTED_OPERATION',
    reason: 'android_clipboard_read_route_unavailable',
    hint: /--test-ime/,
  };

  beforeEach(() => {
    bindAndroidAdbHostStub();
    setAndroidTestImeActiveForTests(DEVICE, true);
  });
  afterEach(() => resetAndroidTestImeActivationCacheForTests());

  function withReader<T>(
    exec: AndroidAdbExecutor,
    run: () => Promise<T>,
    artifact = helperArtifact({ clipboardRead: true }),
  ) {
    return withAndroidAdbProvider(
      { exec, imeHelperArtifact: artifact },
      { serial: DEVICE.id },
      run,
    );
  }

  function readReply(stdout: string, exitCode = 0) {
    return withReader(
      async (args) => {
        if (args[1] === 'settings') {
          assert.deepEqual(args, settings);
          return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
        }
        assert.deepEqual(args, [
          'shell',
          'am',
          'broadcast',
          '-p',
          HELPER_PACKAGE,
          '-a',
          READ_ACTION,
          '--es',
          'protocol',
          'android-ime-helper-v2',
        ]);
        return { exitCode, stdout, stderr: '' };
      },
      () => readAndroidClipboardText(DEVICE),
    );
  }

  test('the read preserves Unicode, whitespace and a genuinely empty clipboard', async () => {
    for (const text of ['', ' Łódź 📋\n']) {
      const encoded = Buffer.from(text).toString('base64');
      assert.equal(await readReply(`Broadcast completed: result=1, data="text=${encoded}"`), text);
    }
  });

  test('clipboard acknowledgements require canonical base64 and valid UTF-8', async () => {
    for (const payload of ['!', 'YQ', 'YR==', '/w==']) {
      await assertRejectsAppError(
        () => readReply(`Broadcast completed: result=1, data="text=${payload}"`),
        unavailable,
      );
    }
  });

  test('a clip without text is distinct from an empty clipboard', async () => {
    await assertRejectsAppError(
      () => readReply('Broadcast completed: result=4, data="clipboard-no-text"'),
      {
        code: 'UNSUPPORTED_OPERATION',
        reason: 'android_clipboard_read_no_text',
        hint: /Copy text/,
      },
    );
  });

  test('a canceled keyboard check interrupts clipboard inspection and reading', async () => {
    const canceled = createRequestCanceledError({ cmd: 'adb' });
    await withReader(
      async () => {
        throw canceled;
      },
      async () => {
        const host = androidNavigationHost();
        const runtime = createAndroidPlatformRuntime({
          ...host,
          androidTools: { ...host.androidTools!, probeClipboardRead: probeAndroidClipboardRead },
        });
        await assert.rejects(
          () => runtime.inspectFacts(DEVICE, ['readClipboard']),
          (error) => error === canceled,
        );
        await assert.rejects(
          () => readAndroidClipboardText(DEVICE),
          (error) => error === canceled,
        );
      },
    );
  });

  test('a plain clipboard broadcast failure keeps its cause and gains a transport reason', async () => {
    const cause = new Error('device disconnected');
    await withReader(
      async (args) => {
        if (args[1] === 'settings') return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
        throw cause;
      },
      async () => {
        const error = await readAndroidClipboardText(DEVICE).catch((error: unknown) => error);
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'COMMAND_FAILED');
        assert.equal(error.details?.reason, 'android_clipboard_read_transport_failed');
        assert.equal(error.cause, cause);
      },
    );
  });

  test('a rejected settings read reports the live probe failure', async () => {
    await withReader(
      async () => {
        throw new Error('timeout');
      },
      () =>
        assertRejectsAppError(() => readAndroidClipboardText(DEVICE), {
          code: 'COMMAND_FAILED',
          reason: 'android_clipboard_read_probe_failed',
        }),
    );
  });

  test('a failed settings command cannot establish that the keyboard changed', async () => {
    await withReader(
      async (args) => {
        assert.deepEqual(args, settings);
        return { exitCode: 1, stdout: '', stderr: 'offline' };
      },
      () =>
        assertRejectsAppError(() => readAndroidClipboardText(DEVICE), {
          code: 'COMMAND_FAILED',
          reason: 'android_clipboard_read_probe_failed',
        }),
    );
  });

  test('a missing answer, rejected payload and transport failure are distinct', async () => {
    await assertRejectsAppError(() => readReply('Broadcasting: Intent'), unavailable);
    await assertRejectsAppError(
      () => readReply('Broadcast completed: result=4, data="too-large"'),
      {
        code: 'UNSUPPORTED_OPERATION',
        reason: 'android_clipboard_read_too_large',
        hint: /48000 UTF-8 bytes/,
      },
    );
    // A failed broadcast at the transport carries the read-boundary transport reason; the
    // original error and its exit evidence survive as cause (#2685).
    await assertRejectsAppError(() => readReply('', 1), {
      code: 'COMMAND_FAILED',
      reason: 'android_clipboard_read_transport_failed',
    });
    // A denied helper ack fails closed on its own typed denial, never as an empty clipboard.
    await assertRejectsAppError(
      () => readReply('Broadcast completed: result=6, data="clipboard-denied:read-threw"'),
      {
        code: 'UNSUPPORTED_OPERATION',
        reason: 'android_clipboard_read_denied',
      },
    );
  });

  test('a keyboard switch after the settings check invalidates the clipboard route', async () => {
    const error = await readReply('Broadcast completed: result=7, data="ime-changed"').catch(
      (error: unknown) => error,
    );
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'android_clipboard_read_route_unavailable');
    assert.equal(error.details?.helperActive, undefined);
  });

  // #2685: the Android 16 clipboard service answers a denied READ_CLIPBOARD access and a
  // genuinely empty clipboard with the same false/null pair, so the helper establishes access
  // first and revalidates the route after a negative pair: the device can lock, or the app-op
  // be ignored, between the preflight and the read. The boundary comparison the review asks
  // for: allowed absence succeeds with empty text under the same selected IME, while a known
  // nonempty clip whose access becomes denied after preflight fails closed with the typed
  // denial — never as a successful empty read.
  test('verified empty access succeeds while a denied access to a nonempty clip fails closed', async () => {
    const nonempty = Buffer.from('CLIPBOARD-MARKER-42').toString('base64');
    // Verified empty: the route held before and after the read, so absence is proven.
    assert.equal(await readReply('Broadcast completed: result=1, data="text="'), '');
    // Denied access discovered by the revalidation after the false/null pair (the device locked
    // or the app-op was ignored after preflight), plus the preflight denials: every code 6 ack
    // fails closed on the typed denial even though a clip exists.
    for (const detail of [
      'clipboard-denied:no-clipboard-service',
      'clipboard-denied:device-locked',
      'clipboard-denied:read-clip-op-denied',
      'clipboard-denied:read-clip-op-mode-1',
      'clipboard-denied:no-appops-service',
      'clipboard-denied:presence-contradicted',
    ]) {
      await assertRejectsAppError(
        () => readReply(`Broadcast completed: result=6, data="${detail}"`),
        {
          code: 'UNSUPPORTED_OPERATION',
          reason: 'android_clipboard_read_denied',
        },
      );
    }
    // A confirmed switch found by the same revalidation stays the route verdict, code 7.
    await assertRejectsAppError(
      () => readReply('Broadcast completed: result=7, data="ime-changed"'),
      {
        code: 'UNSUPPORTED_OPERATION',
        reason: 'android_clipboard_read_route_unavailable',
      },
    );
    // The same nonempty clip read with access established is the clip's text, unchanged.
    assert.equal(
      await readReply(`Broadcast completed: result=1, data="text=${nonempty}"`),
      'CLIPBOARD-MARKER-42',
    );
  });

  test('a read-boundary timeout and cancellation keep their own settled reasons', async () => {
    // An exec-level timeout at the broadcast is rewritten with the transport reason; the settled
    // timeout evidence and the original error survive as cause (#2685).
    await withReader(
      async (args) => {
        if (args[1] === 'settings') {
          assert.deepEqual(args, settings);
          return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
        }
        throw new AppError('COMMAND_FAILED', 'adb timed out after 10000ms', {
          stdout: '',
          stderr: '',
          exitCode: 1,
          timeoutMs: 10_000,
        });
      },
      async () => {
        const error = await readAndroidClipboardText(DEVICE).catch((error: unknown) => error);
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'android_clipboard_read_transport_failed');
        assert.equal(error.details?.timeoutMs, 10_000);
        assert.ok(error.cause instanceof AppError, 'the original error survives as cause');
      },
    );
    // A cancellation of the request keeps its own reason, not the transport one.
    await withReader(
      async (args) => {
        if (args[1] === 'settings') {
          assert.deepEqual(args, settings);
          return { exitCode: 0, stdout: HELPER_SERVICE, stderr: '' };
        }
        throw createRequestCanceledError({ cmd: 'adb' });
      },
      async () => {
        const error = await readAndroidClipboardText(DEVICE).catch((error: unknown) => error);
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'request_canceled');
      },
    );
  });

  async function expectUnavailable() {
    assert.equal(await probeAndroidClipboardRead(DEVICE), 'unsupported');
    await assertRejectsAppError(() => readAndroidClipboardText(DEVICE), unavailable);
  }

  test('a missing bundled helper gives the same setup guidance at admission and read', async () => {
    bindAndroidAdbHostStub({
      resolveHelperArtifact: async () => {
        throw new AppError('UNSUPPORTED_OPERATION', 'missing text entry artifact');
      },
    });
    let calls = 0;
    await withAndroidAdbProvider(
      {
        exec: async () => {
          calls++;
          throw new Error('unexpected adb call');
        },
      },
      { serial: DEVICE.id },
      async () => {
        assert.equal(await probeAndroidClipboardRead(DEVICE), 'setup-failed');
        await assertRejectsAppError(() => readAndroidClipboardText(DEVICE), {
          code: 'UNSUPPORTED_OPERATION',
          reason: 'owner-capability-missing',
          hint: /IME helper artifact/,
        });
      },
    );
    assert.equal(calls, 0);
  });

  test('an undeclared helper or missing ownership refuses before any device call', async () => {
    const unexpected: AndroidAdbExecutor = async () => assert.fail('unexpected adb call');
    await withReader(unexpected, expectUnavailable, helperArtifact());
    await withReader(unexpected, expectUnavailable, helperArtifact({ clipboardRead: false }));
    setAndroidTestImeActiveForTests(DEVICE, false);
    await withReader(unexpected, expectUnavailable);
  });

  test('a switched IME or ownership lost during the settings read prevents broadcast', async () => {
    let current = HELPER_SERVICE;
    let close = false;
    await withReader(
      async (args) => {
        assert.deepEqual(args, settings);
        if (close) setAndroidTestImeActiveForTests(DEVICE, false);
        return { exitCode: 0, stdout: current, stderr: '' };
      },
      async () => {
        assert.equal(await probeAndroidClipboardRead(DEVICE), 'supported');
        current = HELPER_PACKAGE + '/' + HELPER_PACKAGE + '.TestInputMethodService';
        assert.equal(await probeAndroidClipboardRead(DEVICE), 'supported');
        current = 'other/.Keyboard';
        await expectUnavailable();
        current = HELPER_SERVICE;
        close = true;
        await assertRejectsAppError(() => readAndroidClipboardText(DEVICE), unavailable);
      },
    );
  });
});
