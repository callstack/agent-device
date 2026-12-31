import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { ANDROID_TEST_IME_OPEN_HINT, fillAndroid, typeAndroid } from '../text-input.ts';
import { assertRejectsAppError } from './test-utils/app-error.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  androidSnapshotHelperScriptResponse,
} from './test-utils/android-snapshot-helper.ts';
import { withFakeAdb } from './test-utils/fake-adb.ts';

// The fake adb provider installs through the production withAndroidAdbProvider
// scope, so `calls` records device-scoped args without a leading `-s <serial>`.

function isShellInput(args: readonly string[], subcommand: 'tap' | 'text'): boolean {
  return args[0] === 'shell' && args[1] === 'input' && args[2] === subcommand;
}

function isShellKeyevent(args: string[], keycode: string): boolean {
  return (
    args[0] === 'shell' && args[1] === 'input' && args[2] === 'keyevent' && args[3] === keycode
  );
}

test('typeAndroid chunks ASCII input text for shell fallback', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, 'filed the expense');
      assert.deepEqual(shellInputTextCalls(calls), [
        ['shell', 'input', 'text', 'filed%sth'],
        ['shell', 'input', 'text', 'e%sexpens'],
        ['shell', 'input', 'text', 'e'],
      ]);
    },
  );
});

test('typeAndroid passes shell-sensitive ascii text to adb input text', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, 'curtis.layne+test+73kmc@uber.com');
      assert.deepEqual(shellInputTextCalls(calls), [
        ['shell', 'input', 'text', 'curtis.l'],
        ['shell', 'input', 'text', 'ayne+tes'],
        ['shell', 'input', 'text', 't+73kmc@'],
        ['shell', 'input', 'text', 'uber.com'],
      ]);
    },
  );
});

test('typeAndroid preserves percent signs while encoding spaces', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, '50% complete');
      assert.deepEqual(shellInputTextCalls(calls), [
        ['shell', 'input', 'text', '50%%scomp'],
        ['shell', 'input', 'text', 'lete'],
      ]);
    },
  );
});

function decodeShellText(args: readonly string[]): string {
  // Android's input text command decodes space escapes separately for each invocation.
  return (args[3] ?? '').replaceAll('%s', ' ');
}

test('typeAndroid preserves literal %s pairs alongside spaces and across chunks', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      const text = '1234567%s %s%s';
      await typeAndroid(device, text);
      assert.equal(shellInputTextCalls(calls).map(decodeShellText).join(''), text);
    },
  );
});

test('fillAndroid can verify literal %s on the shell route', async () => {
  let state = '';
  await withFakeAdb(
    (args) => {
      const response = snapshotHelperResponse(args, () => state);
      if (response !== undefined) return response;
      if (isShellKeyevent(args, 'KEYCODE_DEL')) state = '';
      if (isShellInput(args, 'text')) state += decodeShellText(args);
      return undefined;
    },
    async ({ device }) => {
      await fillAndroid(device, 10, 10, 'x=%s.');
      assert.equal(state, 'x=%s.');
    },
    {
      provider: { snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT },
    },
  );
}, 10_000);

test('typeAndroid sends one character at a time when delay is requested', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, 'hey', 1);
      assert.deepEqual(shellInputTextCalls(calls), [
        ['shell', 'input', 'text', 'h'],
        ['shell', 'input', 'text', 'e'],
        ['shell', 'input', 'text', 'y'],
      ]);
    },
  );
});

test('typeAndroid shell-quotes text containing shell metacharacters', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, 'otp; echo pwned');
      // The chunk carrying `;` is single-quoted so the device shell cannot
      // re-tokenize it into a second command.
      assert.deepEqual(shellInputTextCalls(calls), [
        ['shell', 'input', 'text', "'otp;%sech'"],
        ['shell', 'input', 'text', 'o%spwned'],
      ]);
    },
  );
});

test('typeAndroid leaves safe text unquoted', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await typeAndroid(device, 'hello');
      assert.deepEqual(shellInputTextCalls(calls), [['shell', 'input', 'text', 'hello']]);
    },
  );
});

test('typeAndroid delays between characters and ENTER, including empty lines', async () => {
  const events: [string, number][] = [];
  await withFakeAdb(
    (args) => {
      if (isShellInput(args, 'text') || isShellKeyevent(args, 'ENTER')) {
        events.push([args.slice(2).join(' '), Date.now()]);
      }
      return undefined;
    },
    async ({ device }) => {
      vi.useFakeTimers({ now: 0 });
      try {
        await Promise.all([typeAndroid(device, '\na\n\nb\n', 50), vi.runAllTimersAsync()]);
        assert.deepEqual(events, [
          ['keyevent ENTER', 0],
          ['text a', 50],
          ['keyevent ENTER', 100],
          ['keyevent ENTER', 150],
          ['text b', 200],
          ['keyevent ENTER', 250],
        ]);
        assert.equal(Date.now(), 250);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

test('typeAndroid counts the send time towards the delay and never catches up after a slow send', async () => {
  const sendMs = [30, 200, 30, 30];
  const starts: number[] = [];
  await withFakeAdb(
    (args) => {
      if (!isShellInput(args, 'text')) return undefined;
      starts.push(Date.now());
      vi.advanceTimersByTime(sendMs[starts.length - 1]!);
      return undefined;
    },
    async ({ device }) => {
      vi.useFakeTimers({ now: 0 });
      try {
        await Promise.all([typeAndroid(device, 'abcd', 75), vi.runAllTimersAsync()]);
        assert.deepEqual(starts, [0, 75, 275, 350]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

test('typeAndroid sends KEYCODE_DEL keyevents for backspace sequences', async () => {
  await withFakeAdb(
    (args) => {
      if (args.includes('KEYCODE_DEL')) return undefined;
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      await typeAndroid(device, '\b\b\b');
      assert.equal(
        calls.some((args) => args.includes('KEYCODE_MOVE_END')),
        false,
      );
      const delCalls = calls.filter(
        (args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'keyevent',
      );
      assert.equal(delCalls.length, 1);
      assert.deepEqual(delCalls[0], [
        'shell',
        'input',
        'keyevent',
        'KEYCODE_DEL',
        'KEYCODE_DEL',
        'KEYCODE_DEL',
      ]);
    },
  );
});

test('typeAndroid respects delayMs when dispatching backspace keyevents', async () => {
  const timestamps: number[] = [];
  await withFakeAdb(
    (args) => {
      if (args.includes('KEYCODE_DEL')) {
        timestamps.push(Date.now());
        return undefined;
      }
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      await typeAndroid(device, '\b\b\b', 20);
      assert.equal(
        calls.some((args) => args.includes('KEYCODE_MOVE_END')),
        false,
      );
      const delCalls = calls.filter(
        (args) => args[0] === 'shell' && args[1] === 'input' && args[2] === 'keyevent',
      );
      assert.equal(delCalls.length, 3);
      for (const call of delCalls) {
        assert.deepEqual(call, ['shell', 'input', 'keyevent', 'KEYCODE_DEL']);
      }
      assert.equal(timestamps.length, 3);
      assert.ok(
        timestamps[1]! - timestamps[0]! >= 15,
        `expected >= 15ms spacing, got ${timestamps[1]! - timestamps[0]!}`,
      );
      assert.ok(
        timestamps[2]! - timestamps[1]! >= 15,
        `expected >= 15ms spacing, got ${timestamps[2]! - timestamps[1]!}`,
      );
    },
  );
});

test('fillAndroid rejects backspace-only text without clearing field', async () => {
  await withFakeAdb(
    () => undefined,
    async ({ calls, device }) => {
      await assert.rejects(
        async () => await fillAndroid(device, 100, 200, '\b\b'),
        (error: unknown) => {
          assert.equal((error as any).code, 'COMMAND_FAILED');
          return true;
        },
      );
      assert.equal(
        calls.some(
          (args) =>
            args.includes('KEYCODE_DEL') ||
            args.includes('KEYCODE_MOVE_END') ||
            (args[1] === 'input' && args[2] === 'text'),
        ),
        false,
      );
    },
  );
});

test('fillAndroid uses chunk-safe shell input and retries when verification still fails', async () => {
  // First `input text` writes a wrong partial value, so attempt 1 fails
  // verification and production retries with the smaller chunk size.
  let state = '';
  let inputTextCount = 0;
  await withFakeAdb(
    (args) => {
      const helperResponse = snapshotHelperResponse(args, () => state);
      if (helperResponse !== undefined) return helperResponse;
      if (isShellInput(args, 'tap')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_MOVE_END')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_DEL')) {
        state = '';
        return undefined;
      }
      if (isShellInput(args, 'text')) {
        inputTextCount += 1;
        state = inputTextCount === 1 ? 'curti' : state + (args[3] ?? '');
        return undefined;
      }
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      await fillAndroid(device, 10, 10, 'curtis.layne+test+73kmc@uber.com');
      assert.equal(
        calls.some((args) => args.join(' ').startsWith('shell cmd clipboard set text')),
        false,
      );
      assert.equal(
        calls.some((args) => args.includes('KEYCODE_PASTE')),
        false,
      );
      assert.ok(shellInputTextCalls(calls).length > 1);
    },
    {
      provider: { snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT },
    },
  );
}, 15_000);

test('fillAndroid keeps delayed typing in typed-input mode', async () => {
  let state = '';
  await withFakeAdb(
    (args) => {
      const helperResponse = snapshotHelperResponse(args, () => state);
      if (helperResponse !== undefined) return helperResponse;
      if (isShellInput(args, 'tap')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_MOVE_END')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_DEL')) {
        state = '';
        return undefined;
      }
      if (isShellInput(args, 'text')) {
        state += args[3] ?? '';
        return undefined;
      }
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ calls, device }) => {
      await fillAndroid(device, 10, 10, 'go', 1);
      assert.equal(shellInputTextCalls(calls).length, 2);
      assert.equal(
        calls.some((args) => args.join(' ').startsWith('shell cmd clipboard set text')),
        false,
      );
      assert.equal(
        calls.some((args) => args.includes('KEYCODE_PASTE')),
        false,
      );
    },
    {
      provider: { snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT },
    },
  );
}, 15_000);

test('fillAndroid tolerates delayed React Native text verification', async () => {
  // The first hierarchy dump reports a stale truncated value (React Native
  // committing late); the later stability dumps report the real text.
  let state = '';
  let dumpCount = 0;
  await withFakeAdb(
    (args) => {
      const helperResponse = snapshotHelperResponse(args, () => {
        dumpCount += 1;
        return dumpCount === 1 ? 'sent the updat' : state;
      });
      if (helperResponse !== undefined) return helperResponse;
      if (isShellInput(args, 'tap')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_MOVE_END')) return undefined;
      if (isShellKeyevent(args, 'KEYCODE_DEL')) {
        state = '';
        return undefined;
      }
      if (isShellInput(args, 'text')) {
        state += decodeShellText(args);
        return undefined;
      }
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ device }) => {
      await fillAndroid(device, 10, 10, 'sent the update');
    },
    {
      provider: { snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT },
    },
  );
}, 10_000);

test('typeAndroid reports clear error when unicode input is unsupported', async () => {
  await withFakeAdb(
    (args) => {
      if (args.join(' ').startsWith('shell cmd clipboard set text')) {
        return 'No shell command implementation.';
      }
      if (isShellInput(args, 'text')) {
        return {
          stderr: "Exception occurred while executing 'text':\njava.lang.NullPointerException\n",
          exitCode: 255,
        };
      }
      return { stderr: `unexpected args: ${args.join(' ')}`, exitCode: 1 };
    },
    async ({ device }) => {
      // #2997: consumers route recovery on the typed reason; the hint stays the
      // direct-interaction `open --test-ime` route and the replay boundary rewrites it.
      await assertRejectsAppError(() => typeAndroid(device, '很'), {
        code: 'COMMAND_FAILED',
        message: /provider-native text injection/i,
        reason: 'android_shell_text_unsupported',
        hint: ANDROID_TEST_IME_OPEN_HINT,
      });
    },
  );
});

function shellInputTextCalls(calls: (readonly string[])[]): (readonly string[])[] {
  return calls.filter((args) => isShellInput(args, 'text'));
}

/**
 * Answers the snapshot-helper version probe and `am instrument` capture with a
 * one-EditText hierarchy holding `resolveText()`, mirroring the PATH-stub
 * helper script this file used before provider injection. Returns undefined for
 * every other invocation so the caller's script keeps handling input actions.
 */
function snapshotHelperResponse(args: string[], resolveText: () => string): string | undefined {
  return androidSnapshotHelperScriptResponse(
    args,
    () =>
      `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node class="android.widget.EditText" text="${resolveText()}" focused="true" bounds="[0,0][200,100]"/></hierarchy>`,
  );
}
