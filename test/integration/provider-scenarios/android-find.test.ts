import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ANDROID_IME_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-ime-helper.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-snapshot-helper.ts';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import { WAIT_REASONS } from '@agent-device/contracts/wait';
import { FIND_NO_MATCH_HINT } from '@agent-device/selectors';
import { arrayEqual, assertCommandCall, assertRpcOk } from './assertions.ts';
import { androidSettingsXml, androidSnapshotHelperOutput } from './android-world.ts';
import {
  androidImeBroadcastAckResult,
  androidImeClearTextBroadcast,
  androidImeInputTextBroadcast,
  androidImeLifecycleAdbResult,
  createAndroidProviderShellState,
  updateAndroidProviderImeShellState,
} from './android-ime-lifecycle-world.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import { createProviderScenarioHarness } from './harness.ts';

test('Provider-backed integration Android find flow covers refs, wait, ambiguity, and first/last selection', async () => {
  const adbCalls: string[][] = [];
  let includeDuplicateAppsRow = false;
  let snapshotHelperInstalled = false;
  const ime = createAndroidProviderShellState();
  const adbProvider: AndroidAdbProvider = {
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    imeHelperArtifact: ANDROID_IME_HELPER_FIXTURE_ARTIFACT,
    exec: async (args) => {
      adbCalls.push([...args]);
      if (args[0] === 'install') snapshotHelperInstalled = true;
      updateAndroidProviderImeShellState([...args], ime);
      if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'text') {
        ime.searchText = String(args[3] ?? '').replaceAll('%s', ' ');
      }
      return androidFindAdbResult(
        [...args],
        ime.searchText,
        includeDuplicateAppsRow,
        ime,
        snapshotHelperInstalled,
      );
    },
  };
  const daemon = await createProviderScenarioHarness({
    androidAdbProvider: () => adbProvider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
  });

  try {
    const client = daemon.client();
    const selection = { platform: 'android' as const, serial: PROVIDER_SCENARIO_ANDROID.id };

    const open = await client.apps.open({ app: 'settings', ...selection });
    assert.equal(open.device?.id, PROVIDER_SCENARIO_ANDROID.id);

    const snapshot = await client.capture.snapshot({ interactiveOnly: true, ...selection });
    assert.equal(snapshot.nodes.find((node) => node.label === 'Apps')?.ref, 'e2');
    assert.equal(snapshot.nodes.find((node) => node.label === 'Search')?.ref, 'e3');

    const attrs = await client.interactions.find({
      locator: 'label',
      query: 'Apps',
      action: 'getAttrs',
      ...selection,
    });
    const attrsRef = attrs.ref;
    assertString(attrsRef, 'find attrs ref');
    assert.match(attrsRef, /^@e\d+$/);
    assert.equal((attrs.node as { label?: string } | undefined)?.label, 'Apps');
    // ADR 0014: a read-only find partially publishes its returned ref, so it is
    // consumed in pinned form (`@eN-s<gen>`) — a plain ref would require a
    // complete frame.
    const attrsGeneration = (attrs as { refsGeneration?: number }).refsGeneration;
    assert.equal(typeof attrsGeneration, 'number');
    const attrsPinnedRef = `${attrsRef}-s${attrsGeneration}`;

    const exists = await client.interactions.find({
      locator: 'label',
      query: 'Apps',
      action: 'exists',
      ...selection,
    });
    assert.equal(exists.found, true);

    // The read-only no-match gets the acting route's recovery hint, without the click-only advice
    // to switch to a lookup.
    for (const args of [
      ['label', 'Nowhere', 'exists'],
      ['label', 'Nowhere', 'get', 'text'],
      ['label', 'Nowhere', 'get', 'attrs'],
    ]) {
      const noMatch = (await daemon.callCommand('find', args, selection)).json?.error?.data;
      assert.equal(noMatch?.code, 'COMMAND_FAILED', args.join(' '));
      assert.equal(noMatch?.details?.dispatched, 'no', args.join(' '));
      assert.equal(noMatch?.hint, FIND_NO_MATCH_HINT, args.join(' '));
    }

    const pressFoundRef = await client.interactions.press({ ref: attrsPinnedRef, ...selection });
    assert.equal(pressFoundRef.x, 88);
    assert.equal(pressFoundRef.y, 151);

    const focusedSearch = await client.interactions.find({
      locator: 'id',
      query: 'search',
      action: 'focus',
      ...selection,
    });
    assert.equal(focusedSearch.x, 195);
    assert.equal(focusedSearch.y, 52);

    const typed = await client.interactions.find({
      locator: 'id',
      query: 'search',
      action: 'type',
      value: 'Display',
      ...selection,
    });
    assert.equal(typed.text, 'Display');

    const searchTextResult = await client.interactions.find({
      locator: 'text',
      query: 'Display',
      action: 'getText',
      ...selection,
    });
    const searchTextRef = searchTextResult.ref;
    assertString(searchTextRef, 'find text ref');
    assert.match(searchTextRef, /^@e\d+$/);
    assert.equal(searchTextResult.text, 'Display');

    const filled = await client.interactions.find({
      locator: 'id',
      query: 'search',
      action: 'fill',
      value: 'Network',
      ...selection,
    });
    assert.equal(filled.text, 'Network');

    // The field's label repeats its typed value (no editable fact: the EditText class decides),
    // so only its identifier satisfies `wait text`.
    const typedWait = await daemon.callCommand('wait', ['text', 'Network', '100'], selection);
    const typedWaitFailure = typedWait.json?.error?.data;
    assert.equal(typedWaitFailure?.code, 'COMMAND_FAILED');
    const waitReason = typedWaitFailure?.details?.reason;
    assert.ok(
      waitReason === WAIT_REASONS.targetAbsent.reason ||
        waitReason === WAIT_REASONS.deadlineExceeded.reason,
      `unexpected wait reason: ${String(waitReason)}`,
    );
    assert.equal(
      assertRpcOk(await daemon.callCommand('wait', ['text', 'id/search', '100'], selection)).text,
      'id/search',
    );

    const waitForApps = await client.interactions.find({
      locator: 'label',
      query: 'Apps',
      action: 'wait',
      timeoutMs: 100,
      ...selection,
    });
    assert.equal(waitForApps.found, true);

    const invalidFlags = await daemon.callCommand('find', ['label', 'Apps', 'click'], {
      findFirst: true,
      findLast: true,
      ...selection,
    });
    assert.equal(invalidFlags.json?.error?.data?.code, 'INVALID_ARGS');
    assert.match(invalidFlags.json?.error?.message ?? '', /only one of --first or --last/);

    includeDuplicateAppsRow = true;
    const duplicateSnapshot = await client.capture.snapshot({
      interactiveOnly: true,
      ...selection,
    });
    assert.equal(
      duplicateSnapshot.nodes.filter((node) => node.label === 'Apps').length,
      2,
      JSON.stringify(duplicateSnapshot.nodes),
    );

    await assert.rejects(
      client.interactions.find({
        locator: 'role',
        query: 'textview',
        action: 'click',
        ...selection,
      }),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'AMBIGUOUS_MATCH',
    );

    const firstAppMatch = await client.interactions.find({
      locator: 'role',
      query: 'textview',
      action: 'click',
      first: true,
      ...selection,
    });
    assert.equal(firstAppMatch.ref, '@e2');
    assert.equal(firstAppMatch.x, 88);
    assert.equal(firstAppMatch.y, 151);

    const lastAppMatch = await client.interactions.find({
      locator: 'role',
      query: 'textview',
      action: 'click',
      last: true,
      ...selection,
    });
    assert.equal(lastAppMatch.ref, '@e4');
    assert.equal(lastAppMatch.x, 122);
    assert.equal(lastAppMatch.y, 217);

    assertCommandCall(adbCalls, ['shell', 'input', 'tap', '88', '151']);
    assertCommandCall(adbCalls, ['shell', 'input', 'tap', '122', '217']);
    assertCommandCall(adbCalls, ['shell', 'input', 'tap', '195', '52']);
    assertCommandCall(adbCalls, androidImeInputTextBroadcast('Display'));
    assertCommandCall(adbCalls, androidImeClearTextBroadcast);
    assertCommandCall(adbCalls, androidImeInputTextBroadcast('Network'));
    assert.equal(
      adbCalls.some((call) => call[0] === 'shell' && call[1] === 'input' && call[2] === 'text'),
      false,
    );
    assert.equal(
      adbCalls.filter((call) => arrayEqual(call, ['shell', 'input', 'tap', '88', '151'])).length,
      2,
    );
  } finally {
    await daemon.close();
  }
});

function androidFindAdbResult(
  args: string[],
  searchText: string,
  includeDuplicateAppsRow: boolean,
  ime: ReturnType<typeof createAndroidProviderShellState>,
  snapshotHelperInstalled: boolean,
): { stdout: string; stderr: string; exitCode: number } {
  if (
    args.join(' ') ===
    'shell cmd package list packages --show-versioncode com.callstack.agentdevice.snapshothelper'
  ) {
    return snapshotHelperInstalled
      ? {
          stdout: `package:com.callstack.agentdevice.snapshothelper versionCode:${ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.versionCode}\n`,
          stderr: '',
          exitCode: 0,
        }
      : { stdout: '', stderr: '', exitCode: 1 };
  }
  const imeResult = androidImeLifecycleAdbResult(args.join(' '), args, ime);
  if (imeResult) return imeResult;
  const imeAck = androidImeBroadcastAckResult(args);
  if (imeAck) return imeAck;
  if (args.join(' ') === 'shell getprop sys.boot_completed') {
    return { stdout: '1\n', stderr: '', exitCode: 0 };
  }
  if (args.join(' ') === 'shell dumpsys window windows') {
    return {
      stdout: 'mCurrentFocus=Window{42 u0 com.android.settings/.Settings}\n',
      stderr: '',
      exitCode: 0,
    };
  }
  if (args.join(' ').startsWith('shell am instrument ')) {
    return {
      stdout: androidSnapshotHelperOutput(
        androidSettingsXml(searchText, { duplicateAppsRow: includeDuplicateAppsRow }),
      ),
      stderr: '',
      exitCode: 0,
    };
  }
  return { stdout: '', stderr: '', exitCode: 0 };
}

function assertString(value: unknown, label: string): asserts value is string {
  assert.equal(typeof value, 'string', `${label} should be a string`);
}
