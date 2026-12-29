import { test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import assert from 'node:assert/strict';
import { ANDROID_EMULATOR } from './test-utils/device-fixtures.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  createAndroidSnapshotHelperExecutor,
} from './test-utils/android-snapshot-helper.ts';
import { AppError } from '@agent-device/kernel/errors';
import { fillAndroid, typeAndroid } from '../text-input.ts';
import { withAndroidAdbProvider, type AndroidAdbExecutor } from '../adb-executor.ts';
import { androidFillFailureDetails, androidFillFailureMessage } from '../fill-verification.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  isAndroidHelperForwardRemoval,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { readTextInXml, verifyFilledXml } from './ui-hierarchy-fixtures.ts';

test('fillAndroid reports when the IME captures input instead of the app field', async () => {
  const calls: (readonly string[])[] = [];
  let imeText = '';
  let snapshotCount = 0;
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (isTextInput(args)) imeText = args[3] ?? '';
      return adbResult('');
    },
    () => {
      snapshotCount += 1;
      return imeCaptureHierarchy(imeText);
    },
    async () => {
      await assert.rejects(
        () => fillAndroid(ANDROID_EMULATOR, 10, 10, 'chips'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(error.message, /captured by the active keyboard/i);
          assert.equal(error.details?.failureReason, 'ime_capture');
          assert.equal(inputDetails(error, 'actualInput')?.resourceId, IME_RESOURCE_ID);
          assert.equal(
            inputDetails(error, 'targetInput')?.resourceId,
            'com.example.shop:id/search',
          );
          return true;
        },
      );
    },
  );

  assert.equal(
    calls.some((args) => args.join('\n') === 'shell\ncmd\nclipboard\nset\ntext'),
    false,
  );
  assert.equal(
    calls.some((args) => args.join('\n') === 'shell\ninput\nkeyevent\nKEYCODE_PASTE'),
    false,
  );
  assert.equal(calls.filter(isTextInput).length, 1);
  assert.equal(snapshotCount, 2);
});

test('fillAndroid detects unknown active IME package during verification', async () => {
  const calls: (readonly string[])[] = [];
  let imeText = '';
  let snapshotCount = 0;
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (args.join('\n') === 'shell\ndumpsys\ninput_method') {
        return adbResult(vendorImeWithAppFocusInputMethodDump());
      }
      if (isTextInput(args)) imeText = args[3] ?? '';
      return adbResult('');
    },
    () => {
      snapshotCount += 1;
      return vendorImeCaptureHierarchy(imeText);
    },
    async () => {
      await assert.rejects(
        () => fillAndroid(ANDROID_EMULATOR, 10, 10, 'chips'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.equal(error.details?.failureReason, 'ime_capture');
          assert.equal(inputDetails(error, 'actualInput')?.packageName, 'com.vendor.keyboard');
          assert.equal(
            inputDetails(error, 'targetInput')?.resourceId,
            'com.example.shop:id/search',
          );
          return true;
        },
      );
    },
  );

  assert.equal(calls.filter(isTextInput).length, 1);
  assert.equal(snapshotCount, 2);
});

// The ASCII limit belongs to the shell writer, so it is enforced only once the active input method
// has been read and turned out not to be the helper — never before that read.

test('typeAndroid rejects unicode text once a third-party IME puts it on the shell path', async () => {
  const calls: (readonly string[])[] = [];
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (args.join('\n') === 'shell\ndumpsys\ninput_method') {
        return adbResult(vendorImeWithAppFocusInputMethodDump());
      }
      return adbResult('');
    },
    async () => {
      await assert.rejects(
        () => typeAndroid(ANDROID_EMULATOR, '很 ☝ 😀'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(error.message, /provider-native text injection/i);
          assert.equal(error.details?.backend, 'adb-shell');
          return true;
        },
      );
    },
  );

  assert.equal(calls.filter(isTextInput).length, 0);
});

test('fillAndroid rejects unicode text once a third-party IME puts it on the shell path', async () => {
  const calls: (readonly string[])[] = [];
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (args.join('\n') === 'shell\ndumpsys\ninput_method') {
        return adbResult(vendorImeWithAppFocusInputMethodDump());
      }
      return adbResult('');
    },
    () => androidInputXml({ text: 'Search Products' }),
    async () => {
      await assert.rejects(
        () => fillAndroid(ANDROID_EMULATOR, 10, 10, '很 ☝ 😀'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(error.message, /provider-native text injection/i);
          assert.equal(error.details?.backend, 'adb-shell');
          return true;
        },
      );
    },
  );

  assert.equal(calls.filter(isTextInput).length, 0);
  assert.equal(
    calls.some(isDeleteKey),
    false,
    'refusing the text must not have cleared the field first',
  );
});

test('typeAndroid refuses shell fallback when the IME owns input focus', async () => {
  const calls: (readonly string[])[] = [];
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (args.join('\n') === 'shell\ndumpsys\ninput_method') {
        return adbResult(imeOwnedInputMethodDump());
      }
      if (isTextInput(args)) throw new Error('input text should not run');
      return adbResult('');
    },
    async () => {
      await assert.rejects(
        () => typeAndroid(ANDROID_EMULATOR, 'filed the expense'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(error.message, /KEYBOARD_OVERLAY_BLOCKING/);
          assert.equal(error.details?.failureReason, 'ime_capture');
          assert.equal(error.details?.inputOwner, 'ime');
          assert.equal(error.details?.inputMethodPackage, 'com.google.android.inputmethod.latin');
          return true;
        },
      );
    },
  );

  assert.equal(calls.filter(isTextInput).length, 0);
});

test('fillAndroid refuses shell fallback after focus when the IME owns input focus', async () => {
  const calls: (readonly string[])[] = [];
  await withFillAdb(
    async (args) => {
      calls.push(args);
      if (args.join('\n') === 'shell\ndumpsys\ninput_method') {
        return adbResult(imeOwnedInputMethodDump());
      }
      if (isTextInput(args)) throw new Error('input text should not run');
      return adbResult('');
    },
    async () => {
      await assert.rejects(
        () => fillAndroid(ANDROID_EMULATOR, 10, 10, 'filed the expense'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          assert.match(error.message, /KEYBOARD_OVERLAY_BLOCKING/);
          assert.equal(error.details?.failureReason, 'ime_capture');
          assert.equal(error.details?.action, 'fill');
          return true;
        },
      );
    },
  );

  assert.equal(
    calls.some((args) => args.join('\n') === 'shell\ninput\ntap\n10\n10'),
    true,
  );
  assert.equal(calls.filter(isDeleteKey).length, 0);
  assert.equal(calls.filter(isTextInput).length, 0);
});

test('fillAndroid delegates target replacement to provider-native text injection', async () => {
  const calls: unknown[] = [];
  let value = '';
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () => androidInputXml({ text: value }),
      }),
      text: async (request) => {
        calls.push(request);
        value = request.text;
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await fillAndroid(ANDROID_EMULATOR, 10, 10, 'filed the expense');
    },
  );

  assert.deepEqual(calls, [
    {
      action: 'fill',
      target: { x: 10, y: 10 },
      text: 'filed the expense',
      delayMs: 0,
    },
  ]);
});

test('fillAndroid fills but reports the resolved identity unverified when the pre-read capture fails', async () => {
  let captures = 0;
  let value = '';
  let result: Awaited<ReturnType<typeof fillAndroid>>;
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () => {
          captures += 1;
          if (captures === 1) throw new Error('pre-read capture failed');
          return phoneInputXml(value);
        },
      }),
      text: async (request) => {
        value = request.text;
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      result = await fillAndroid(
        ANDROID_EMULATOR,
        10,
        10,
        '42',
        0,
        {},
        {
          identifier: 'com.example:id/phone',
          bundleId: 'com.example',
          type: 'android.widget.EditText',
        },
      );
    },
  );

  assert.equal(value, '42');
  assert.deepEqual(result!, { targetIdentity: 'unverified' });
});

test('fillAndroid returns target-bound unconfirmed evidence when an input mask reformats text', async () => {
  const calls: unknown[] = [];
  let value = '12 123 4567';
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () => phoneInputXml(value),
      }),
      text: async (request) => {
        calls.push(request);
        value = '05 012 3456';
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      const result = await fillAndroid(ANDROID_EMULATOR, 100, 50, '0501234567');

      assert.deepEqual(result, {
        verification: 'unconfirmed',
        requested: '0501234567',
        before: '12 123 4567',
        after: '05 012 3456',
        target: {
          resourceId: 'com.example:id/phone',
          className: 'android.widget.EditText',
          packageName: 'com.example',
          rect: { x: 0, y: 0, width: 200, height: 100 },
        },
      });
    },
  );

  assert.equal(calls.length, 1, 'an ambiguous committed fill must not be repeated');
});

test('fillAndroid reports an empty field the app formats into its hint string as unconfirmed, with no old value', async () => {
  let filled = false;
  const phoneHintXml = (hintShowing: boolean) =>
    `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="(555) 123-4567" hint="(555) 123-4567" hint-showing="${hintShowing}" resource-id="com.example:id/phone" focused="true" bounds="[0,0][200,100]"/></hierarchy>`;
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () => phoneHintXml(!filled),
      }),
      text: async () => {
        filled = true;
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      const result = await fillAndroid(ANDROID_EMULATOR, 100, 50, '5551234567');

      assert.deepEqual(result, {
        verification: 'unconfirmed',
        requested: '5551234567',
        before: null,
        after: '(555) 123-4567',
        target: {
          resourceId: 'com.example:id/phone',
          className: 'android.widget.EditText',
          packageName: 'com.example',
          rect: { x: 0, y: 0, width: 200, height: 100 },
        },
      });
    },
  );
});

test('fillAndroid fails, not unconfirmed, when a fill leaves a pre-filled field on its hint', async () => {
  let hintShowing = false;
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () =>
          hintShowing
            ? `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="Phone" hint="Phone" hint-showing="true" resource-id="com.example:id/phone" focused="true" bounds="[0,0][200,100]"/></hierarchy>`
            : phoneInputXml('12 123 4567'),
      }),
      text: async () => {
        hintShowing = true;
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await assert.rejects(fillAndroid(ANDROID_EMULATOR, 100, 50, '0501234567'), {
        code: 'COMMAND_FAILED',
      });
    },
  );
});

test('fillAndroid waits for settled app text before reporting success', async () => {
  let typed = '';
  let dumpCount = 0;
  let inputCount = 0;
  await withFillAdb(
    async (args) => {
      if (isDeleteKey(args)) typed = '';
      if (isTextInput(args)) {
        inputCount += 1;
        typed += args[3] ?? '';
      }
      return adbResult('');
    },
    () => {
      dumpCount += 1;
      const visibleText = dumpCount <= 1 ? typed : dumpCount <= 3 ? 'file' : 'filed';
      return androidInputXml({ text: visibleText });
    },
    async () => {
      await fillAndroid(ANDROID_EMULATOR, 10, 10, 'filed');
    },
  );

  assert.equal(inputCount, 1);
  assert.ok(dumpCount >= 4);
});

test('verifyAndroidFilledTextInHierarchy accepts matching-length masked password verification', () => {
  const verification = verifyFilledXml(
    passwordHierarchy(maskBullets('Test@123')),
    10,
    10,
    'Test@123',
  );

  assert.equal(verification.ok, true);
  assert.equal(verification.masked, true);
});

test('verifyAndroidFilledTextInHierarchy accepts Android sentence autocapitalization', () => {
  const verification = verifyFilledXml(
    androidInputXml({ text: 'Sent the update' }),
    10,
    10,
    'sent the update',
  );

  assert.equal(verification.ok, true);
});

// The keyboard opening moves the field off the fill point, so the read-back finds it only as the
// focused input. That must hold for every field the snapshot publishes, not only an EditText class.
test.for([
  {
    name: 'an AutoCompleteTextView',
    attrs: 'class="android.widget.AutoCompleteTextView" editable="true"',
  },
  {
    name: 'an AutoCompleteTextView in a dump with no editable fact',
    attrs: 'class="android.widget.AutoCompleteTextView"',
  },
  {
    name: 'a custom class the helper reports as editable',
    attrs: 'class="com.example.CityInput" editable="true"',
  },
])(
  'verifyAndroidFilledTextInHierarchy follows $name the keyboard moved off the fill point',
  ({ attrs }) => {
    const verification = verifyFilledXml(movedFocusedNodeXml(attrs), 540, 2116, 'Ber');

    assert.equal(verification.ok, true);
    assert.equal(verification.actualInput?.resourceId, 'com.example:id/city');
  },
);

test.for([
  { name: 'a button', attrs: 'class="android.widget.Button"' },
  {
    name: 'a field class the helper reports as not editable',
    attrs: 'class="android.widget.AutoCompleteTextView" editable="false"',
  },
  { name: 'a node with no class', attrs: 'class=""' },
])(
  'verifyAndroidFilledTextInHierarchy does not take $name focused away from the fill point as the field',
  ({ attrs }) => {
    const verification = verifyFilledXml(movedFocusedNodeXml(attrs), 540, 2116, 'Ber');

    assert.equal(verification.ok, false);
    assert.equal(verification.actualInput, null);
  },
);

test('verifyAndroidFilledTextInHierarchy accepts a cleared AutoCompleteTextView for an empty expectation', () => {
  const verification = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.AutoCompleteTextView" editable="true" focused="true" bounds="[0,0][200,100]"/></hierarchy>',
    10,
    10,
    '',
  );

  assert.equal(verification.ok, true);
});

// `fill <target> ""` is the clear-field primitive (#2063). A cleared EditText carries no `text`
// attribute at all, so the dump reads back as null while the expectation is "": without an
// explicit empty rule the clear succeeds on the device and is still reported as text_mismatch.
test('verifyAndroidFilledTextInHierarchy accepts a cleared field for an empty expectation', () => {
  const clearedByAttribute = verifyFilledXml(androidInputXml({ text: '' }), 10, 10, '');
  assert.equal(clearedByAttribute.ok, true);

  const clearedWithoutAttribute = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" focused="true" bounds="[0,0][200,100]"/></hierarchy>',
    10,
    10,
    '',
  );
  assert.equal(clearedWithoutAttribute.ok, true);
});

test('verifyAndroidFilledTextInHierarchy refuses an empty expectation when no input is observed at all', () => {
  // `actual` is null both for a cleared field and for NO field: a wrong point or lost focus
  // must not satisfy the empty expectation, or three such samples become a stable success for
  // a clear that never touched an app input.
  const noInputAnywhere = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>',
    10,
    10,
    '',
  );
  assert.equal(noInputAnywhere.ok, false);
  assert.equal(noInputAnywhere.actualInput, null);

  const inputElsewhere = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" bounds="[500,500][700,600]"/></hierarchy>',
    10,
    10,
    '',
  );
  assert.equal(inputElsewhere.ok, false);
});

// Live Pixel 9 emulator (Settings search, adb-shell channel): a CLEARED EditText dumps its hint
// as `text` ("Search settings"), because getText() returns the hint for an empty field on
// modern Android. The helper's hint-showing fact is the only way to tell that apart from a
// field whose VALUE equals the hint string.
test('verifyAndroidFilledTextInHierarchy accepts hint-only text for an empty expectation', () => {
  const hintShowing = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="Search settings" hint-showing="true" focused="true" bounds="[0,0][200,100]"/></hierarchy>',
    10,
    10,
    '',
  );
  assert.equal(hintShowing.ok, true);

  // Without the fact, identical text is a real value and the clear must NOT verify.
  const valueEqualsHint = verifyFilledXml(androidInputXml({ text: 'Search settings' }), 10, 10, '');
  assert.equal(valueEqualsHint.ok, false);
});

test('verifyAndroidFilledTextInHierarchy treats hint-only text as an empty value for a non-empty expectation', () => {
  const verification = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="Search settings" hint-showing="true" focused="true" bounds="[0,0][200,100]"/></hierarchy>',
    10,
    10,
    'battery saver',
  );
  assert.equal(verification.ok, false);
  assert.equal(verification.actual, 'Search settings');
  // The failure names the placeholder the dump text was, so "actual" is not read as a typed value.
  assert.equal(verification.actualInput?.hintShowing, true);
});

test('verifyAndroidFilledTextInHierarchy carries the helper hint onto the observed node', () => {
  const verification = verifyFilledXml(
    '<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="Acme" hint="e.g. Merchant" hint-showing="false" focused="true" bounds="[0,0][200,100]"/></hierarchy>',
    10,
    10,
    'Acme Ltd',
  );
  assert.equal(verification.ok, false);
  assert.equal(verification.actualInput?.placeholder, 'e.g. Merchant');
  assert.equal(verification.actualInput?.hintShowing, false);
});

test('verifyAndroidFilledTextInHierarchy still refuses a non-empty field for an empty expectation', () => {
  const verification = verifyFilledXml(androidInputXml({ text: 'still here' }), 10, 10, '');

  assert.equal(verification.ok, false);
  assert.equal(verification.actual, 'still here');
});

test('verifyAndroidFilledTextInHierarchy rejects near-complete prefixes', () => {
  const verification = verifyFilledXml(
    androidInputXml({ text: 'filed the expens' }),
    10,
    10,
    'filed the expense',
  );

  assert.equal(verification.ok, false);
  assert.equal(verification.actual, 'filed the expens');
});

test('a clipped text prefix does not verify an equal-length fill or answer a text read', () => {
  const complete = androidInputXml({ text: 'filed the expense' });
  const clipped = complete.replace(
    'text="filed the expense"',
    'text="filed the expense" text-clipped="true"',
  );

  assert.equal(verifyFilledXml(complete, 10, 10, 'filed the expense').ok, true);
  const clippedVerification = verifyFilledXml(clipped, 10, 10, 'filed the expense');
  assert.equal(clippedVerification.ok, false);
  assert.equal(clippedVerification.actual, null);
  assert.equal(readTextInXml(complete, 10, 10), 'filed the expense');
  assert.equal(readTextInXml(clipped, 10, 10), null);
});

test('a clipped text prefix verifies a longer expected value only when it is that value prefix', () => {
  const clipped = androidInputXml({ text: 'abcde' }).replace(
    'text="abcde"',
    'text="abcde" text-clipped="true"',
  );

  assert.equal(verifyFilledXml(clipped, 10, 10, 'abcdefgh').ok, true);
  assert.equal(verifyFilledXml(clipped, 10, 10, 'abcxefgh').ok, false);
});

test('verifyAndroidFilledTextInHierarchy does not treat inputmethod substring as IME ownership', () => {
  const verification = verifyFilledXml(
    appPackageWithInputMethodSubstringHierarchy(),
    10,
    10,
    'chips',
  );

  assert.equal(verification.ok, true);
  assert.notEqual(verification.reason, 'ime_capture');
  assert.equal(verification.actualInput?.packageName, 'com.example.inputmethod.demo');
  assert.equal(verification.actualInput?.inputMethodOwned, false);
});

test('verifyAndroidFilledTextInHierarchy treats active unknown IME package as IME ownership', () => {
  const verification = verifyFilledXml(vendorImeCaptureHierarchy('chips'), 10, 10, 'chips', {
    activeInputMethodPackage: 'com.vendor.keyboard',
  });

  assert.equal(verification.ok, false);
  assert.equal(verification.reason, 'ime_capture');
  assert.equal(verification.actualInput?.packageName, 'com.vendor.keyboard');
  assert.equal(verification.actualInput?.inputMethodOwned, true);
});

test('verifyAndroidFilledTextInHierarchy rejects reverse sentence autocapitalization mismatch', () => {
  const verification = verifyFilledXml(androidInputXml({ text: 'john' }), 10, 10, 'John');

  assert.equal(verification.ok, false);
});

test('verifyAndroidFilledTextInHierarchy does not ignore broader case mismatches', () => {
  const verification = verifyFilledXml(
    androidInputXml({ text: 'SENT THE UPDATE' }),
    10,
    10,
    'sent the update',
  );

  assert.equal(verification.ok, false);
});

// The delete burst used to be sized from the INCOMING text, so the empty clear (#2063) sent the
// 12/24-delete minimums and could never empty a field longer than 36 characters — leaving residue
// after reporting failure. The clear must be sized from the value being removed.
test('fillAndroid sizes the empty clear from the field content, not the empty text', async () => {
  let value = 'a'.repeat(70);
  let deletes = 0;
  await withFillAdb(
    async (args) => {
      if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'keyevent') {
        const count = args.filter((arg) => arg === 'KEYCODE_DEL').length;
        deletes += count;
        value = value.slice(0, Math.max(0, value.length - count));
      }
      return adbResult('');
    },
    () => androidInputXml({ text: value }),
    async () => {
      await fillAndroid(ANDROID_EMULATOR, 10, 10, '');
    },
  );
  assert.equal(value, '');
  assert.ok(deletes >= 70, `expected the clear to cover the 70-char value, sent ${deletes}`);
});

// A masked value only ever compares by length, and the empty expectation (#2063) accepts an
// observed masked node with no dump text: a masked field WITH content dumps its bullet run.
// Matches iOS, where clearing a secure field succeeds unverified instead of failing after the
// clear worked.
test('verifyAndroidFilledTextInHierarchy accepts a cleared masked field for an empty expectation', () => {
  const cleared = verifyFilledXml(passwordHierarchy(''), 10, 10, '');
  assert.equal(cleared.ok, true);
  assert.equal(cleared.masked, true);

  const residue = verifyFilledXml(passwordHierarchy(maskBullets('Test@123')), 10, 10, '');
  assert.equal(residue.ok, false);
  assert.equal(residue.reason, 'masked_unverified');
});

test('fillAndroid accepts matching-length masked password verification', async () => {
  let typed = '';
  await withFillAdb(
    async (args) => {
      if (isDeleteKey(args)) typed = '';
      if (isTextInput(args)) typed = args[3] ?? '';
      return adbResult('');
    },
    () => passwordHierarchy(maskBullets(typed)),
    async () => {
      await fillAndroid(ANDROID_EMULATOR, 10, 10, 'Test@123');
    },
  );
});

test('verifyAndroidFilledTextInHierarchy redacts masked password values on wrong-length failure', () => {
  const exposedPasswordValue = 'secret-value';
  const verification = verifyFilledXml(passwordHierarchy(exposedPasswordValue), 10, 10, 'Test@123');

  assert.equal(verification.ok, false);
  assertMaskedPasswordFailure(
    androidFillFailureMessage(verification),
    androidFillFailureDetails('Test@123', verification),
    exposedPasswordValue,
  );
});

test('readAndroidTextAtPointInHierarchy reads the EditText under the requested point', () => {
  const hierarchy = `<?xml version="1.0" encoding="UTF-8"?><hierarchy>
<node package="com.example" class="android.widget.EditText" text="Ada Lovelace" resource-id="com.example:id/field-name" focused="false" bounds="[0,0][200,100]"/>
<node package="com.example" class="android.widget.EditText" text="fallback@example.com" resource-id="com.example:id/field-email" focused="true" bounds="[0,200][200,300]"/>
</hierarchy>`;

  assert.equal(readTextInXml(hierarchy, 100, 50), 'Ada Lovelace');
  assert.equal(readTextInXml(hierarchy, 100, 250), 'fallback@example.com');
});

test('fillAndroid confirms a moved clear through one warm helper', async () => {
  const calls: (readonly string[])[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  let typed = 'before';
  let captureCount = 0;
  const provider = createPersistentSnapshotHelperProvider({
    calls,
    spawnArgs,
    processes,
    sessionInput: (input) => {
      if (input.kind === 'fill') typed = input.text ?? '';
    },
    sessionSnapshotMetadata: () => ({ cacheInvalidated: 'true', missingRootWindowTypes: '' }),
    sessionXml: () => {
      captureCount += 1;
      const xml = phoneInputXml(typed);
      return captureCount === 1
        ? xml
        : xml
            .replace('[0,0][200,100]', '[400,0][600,100]')
            .replace(
              '</hierarchy>',
              '<node package="com.example" class="android.widget.EditText" text="D" resource-id="decoy" focused="false" bounds="[0,0][200,100]"/></hierarchy>',
            );
    },
  });

  await resetAndroidSnapshotHelperSessions();
  await withAndroidAdbProvider(
    {
      ...provider,
      exec: async (args, options) => {
        if (isDeleteKey(args)) typed = '';
        if (isTextInput(args)) typed = args[3] ?? '';
        if (
          args.join(' ').includes('dumpsys package') ||
          (args[0] === 'shell' && args[1] === 'pm' && args[2] === 'path') ||
          args[0] === 'pull'
        ) {
          return provider.exec(args, options);
        }
        if (args[0] === 'shell' && args[1] !== 'am') return adbResult('');
        return await provider.exec(args, options);
      },
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await fillAndroid(ANDROID_EMULATOR, 10, 10, '', 0, {
        helperSessionScope: 'daemon-session',
      });
    },
  );

  // One pre-action target read plus the two settling samples the text held for.
  assert.equal(typed, '');
  assert.equal(captureCount, 3);
  assert.equal(spawnArgs.length, 1);
  assert.equal(calls.filter(isAndroidHelperForwardRemoval).length, 0);
  assert.equal(processes[0]?.exitCode, null);
  await resetAndroidSnapshotHelperSessions();
});

const IME_RESOURCE_ID = 'com.google.android.inputmethod.latin:id/0_resource_name_obfuscated';

async function withFillAdb(exec: AndroidAdbExecutor, fn: () => Promise<void>): Promise<void>;
async function withFillAdb(
  exec: AndroidAdbExecutor,
  captureXml: () => string | Promise<string>,
  fn: () => Promise<void>,
): Promise<void>;
async function withFillAdb(
  exec: AndroidAdbExecutor,
  captureXmlOrFn: (() => string | Promise<string>) | (() => Promise<void>),
  maybeFn?: () => Promise<void>,
): Promise<void> {
  const captureXml = maybeFn
    ? (captureXmlOrFn as () => string | Promise<string>)
    : () => {
        throw new Error('snapshot helper capture was not expected');
      };
  const fn = maybeFn ?? (captureXmlOrFn as () => Promise<void>);
  await withAndroidAdbProvider(
    {
      exec: createAndroidSnapshotHelperExecutor({ exec, captureXml }),
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    },
    { serial: ANDROID_EMULATOR.id },
    fn,
  );
}

function adbResult(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 };
}

function isTextInput(args: readonly string[]): boolean {
  return args[0] === 'shell' && args[1] === 'input' && args[2] === 'text';
}

function isDeleteKey(args: readonly string[]): boolean {
  return args.join('\n') === 'shell\ninput\nkeyevent\nKEYCODE_DEL';
}

function inputDetails(error: AppError, key: 'actualInput' | 'targetInput') {
  return error.details?.[key] as Record<string, unknown> | null | undefined;
}

function imeOwnedInputMethodDump(): string {
  return [
    'mInputShown=true',
    'mCurMethodId=com.google.android.inputmethod.latin/.LatinIME',
    'packageName=com.google.android.inputmethod.latin',
    `resourceId=${IME_RESOURCE_ID}`,
    'inputType=0x1',
  ].join('\n');
}

function vendorImeWithAppFocusInputMethodDump(): string {
  return [
    'mInputShown=true',
    'mCurMethodId=com.vendor.keyboard/.VendorIme',
    'packageName=com.example.shop',
    'resourceId=com.example.shop:id/search',
    'inputType=0x1',
  ].join('\n');
}

function assertMaskedPasswordFailure(
  message: string,
  details: Record<string, unknown>,
  exposedPasswordValue: string,
): void {
  assert.match(message, /could not confirm masked text value/i);
  assert.equal(details.failureReason, 'masked_unverified');
  assert.equal(details.masked, true);
  assert.equal(details.expected, undefined);
  assert.equal(details.expectedLength, 8);
  assert.equal(details.actual, null);
  assert.equal(details.actualLength, exposedPasswordValue.length);
  assert.equal(detailsInput(details, 'actualInput')?.text, null);
  assert.equal(detailsInput(details, 'actualInput')?.textRedacted, true);
  assert.equal(detailsInput(details, 'targetInput')?.text, null);
  assert.doesNotMatch(JSON.stringify(details), /Test@123|secret-value/);
}

function detailsInput(details: Record<string, unknown>, key: 'actualInput' | 'targetInput') {
  return details[key] as Record<string, unknown> | null | undefined;
}

function imeCaptureHierarchy(imeText: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy>
<node package="com.example.shop" class="android.widget.EditText" text="Search Products" resource-id="com.example.shop:id/search" focused="false" bounds="[0,0][300,100]"/>
<node package="com.google.android.inputmethod.latin" class="android.widget.EditText" text="${imeText}" resource-id="${IME_RESOURCE_ID}" focused="true" bounds="[0,700][300,800]"/>
</hierarchy>`;
}

function vendorImeCaptureHierarchy(imeText: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy>
<node package="com.example.shop" class="android.widget.EditText" text="Search Products" resource-id="com.example.shop:id/search" focused="false" bounds="[0,0][300,100]"/>
<node package="com.vendor.keyboard" class="android.widget.EditText" text="${imeText}" resource-id="com.vendor.keyboard:id/composing" focused="true" bounds="[0,700][300,800]"/>
</hierarchy>`;
}

function passwordHierarchy(mask: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="${mask}" password="true" focused="true" bounds="[0,0][200,100]"/></hierarchy>`;
}

function androidInputXml(options: { text: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="${options.text}" focused="true" bounds="[0,0][200,100]"/></hierarchy>`;
}

function movedFocusedNodeXml(attrs: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]"/><node package="com.example" ${attrs} text="Ber" resource-id="com.example:id/city" focused="true" bounds="[42,1399][1038,1517]"/></hierarchy>`;
}

function phoneInputXml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy><node package="com.example" class="android.widget.EditText" text="${text}" resource-id="com.example:id/phone" focused="true" bounds="[0,0][200,100]"/></hierarchy>`;
}

function appPackageWithInputMethodSubstringHierarchy(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy>
<node package="com.example.shop" class="android.widget.EditText" text="Search Products" resource-id="com.example.shop:id/search" focused="false" bounds="[0,0][300,100]"/>
<node package="com.example.inputmethod.demo" class="android.widget.EditText" text="chips" resource-id="com.example.inputmethod.demo:id/search" focused="true" bounds="[0,700][300,800]"/>
</hierarchy>`;
}

function maskBullets(value: string): string {
  return Array.from(value)
    .map(() => '&#8226;')
    .join('');
}
// The provider-native clear is a device-side key sequence; if it silently did nothing,
// `fill ""` must still report failure, not exit 0 (#3358 review).
test('fillAndroid with an empty text fails, not unconfirmed, when a provider fill leaves the old value', async () => {
  const value = 'old value';
  await withAndroidAdbProvider(
    {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      exec: createAndroidSnapshotHelperExecutor({
        exec: async (args) => {
          throw new Error(`unexpected adb call: ${args.join(' ')}`);
        },
        captureXml: () => androidInputXml({ text: value }),
      }),
      text: async () => {
        // The instance keys cleared nothing: the field still holds its old value.
      },
    },
    { serial: ANDROID_EMULATOR.id },
    async () => {
      await assert.rejects(
        () => fillAndroid(ANDROID_EMULATOR, 100, 50, ''),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.code, 'COMMAND_FAILED');
          // The failure must be the verification reading the stale field back, not an earlier
          // dispatch refusal: the mismatch names the empty expectation and the old value.
          assert.equal(error.details?.failureReason, 'text_mismatch');
          assert.equal(error.details?.expected, '');
          assert.equal(error.details?.actual, value);
          return true;
        },
      );
    },
  );
});

test('a live text read keeps the resolved identity when its old point covers a sibling', () => {
  const xml = `<hierarchy>
    <node package="com.example" class="android.widget.TextView" resource-id="window-state" text="portrait" bounds="[200,0][300,100]" />
    <node package="com.example" class="android.widget.TextView" resource-id="app-state" text="active" bounds="[0,0][100,100]" />
  </hierarchy>`;
  const target = {
    identifier: 'window-state',
    bundleId: 'com.example',
    type: 'android.widget.TextView',
  };
  assert.equal(readTextInXml(xml, 50, 50, target), 'portrait');
  assert.equal(readTextInXml(xml, 50, 50, { ...target, bundleId: 'other.app' }), null);
  assert.equal(readTextInXml(xml.replace('app-state', 'window-state'), 50, 50, target), 'active');
});
