import assert from 'node:assert/strict';
import { beforeEach, describe, test, vi } from 'vitest';
import { createCommandSurfaceAgentDevice } from '@agent-device/command-runtime';
import { ANDROID_IME_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-ime-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  trustedInstalledSnapshotHelperResult,
} from '../../../src/__tests__/test-utils/android-snapshot-helper.ts';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import type { CommandClock } from '@agent-device/contracts/runtime-contract';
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
import {
  createProviderScenarioHarness,
  PROVIDER_SCENARIO_SETUP_TIMEOUT_MS,
  type ProviderScenarioHarness,
} from './harness.ts';

const selection = { platform: 'android' as const, serial: PROVIDER_SCENARIO_ANDROID.id };

describe('Provider-backed integration Android find flow', () => {
  let daemon: ProviderScenarioHarness;
  let adbCalls: string[][];
  let includeDuplicateAppsRow: boolean;
  let waitClock: CommandClock | undefined;
  let expireNextCapture = false;
  let captureAborted: boolean;

  beforeEach(async ({ onTestFinished }) => {
    adbCalls = [];
    includeDuplicateAppsRow = false;
    captureAborted = false;
    const ime = createAndroidProviderShellState();
    const adbProvider: AndroidAdbProvider = {
      snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
      imeHelperArtifact: ANDROID_IME_HELPER_FIXTURE_ARTIFACT,
      exec: async (args, options) => {
        if (expireNextCapture && args.join(' ').startsWith('shell am instrument ')) {
          expireNextCapture = false;
          vi.advanceTimersByTime(1);
          captureAborted = options?.signal?.aborted === true;
          options?.signal?.throwIfAborted();
        }
        adbCalls.push([...args]);
        updateAndroidProviderImeShellState([...args], ime);
        if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'text') {
          ime.searchText = String(args[3] ?? '').replaceAll('%s', ' ');
        }
        return androidFindAdbResult([...args], ime.searchText, includeDuplicateAppsRow, ime);
      },
    };
    daemon = await createProviderScenarioHarness({
      createCommandSurface: async (config) =>
        createCommandSurfaceAgentDevice({ ...config, clock: waitClock ?? config.clock }),
      androidAdbProvider: () => adbProvider,
      deviceInventoryProvider: async () => [PROVIDER_SCENARIO_ANDROID],
    });

    onTestFinished(() => daemon.close());
    const open = await daemon.client().apps.open({ app: 'settings', ...selection });
    assert.equal(open.device?.id, PROVIDER_SCENARIO_ANDROID.id);
  }, PROVIDER_SCENARIO_SETUP_TIMEOUT_MS);

  test('covers refs, wait, ambiguity, and first/last selection', async () => {
    const client = daemon.client();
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

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      // The field's label repeats its typed value (no editable fact: the EditText class decides),
      // so only its identifier satisfies `wait text`.
      const waitForNetwork = () =>
        daemon.callCommand('wait', ['text', 'Network', '100'], selection);
      waitClock = {
        now: () => Date.now(),
        sleep: async (ms) => {
          vi.advanceTimersByTime(ms);
        },
      };
      const absent = (await waitForNetwork()).json?.error?.data?.details;
      assert.equal(absent?.reason, WAIT_REASONS.targetAbsent.reason);
      assert.equal(absent.readableCaptures, 1);
      assert.equal(absent.waitedMs, 100);

      // Wake one millisecond early so the deadline cancels a second capture in flight.
      waitClock.sleep = async (ms) => {
        vi.advanceTimersByTime(ms - 1);
        expireNextCapture = true;
      };
      const deadline = (await waitForNetwork()).json?.error?.data?.details;
      assert.equal(captureAborted, true);
      assert.equal(deadline?.reason, WAIT_REASONS.deadlineExceeded.reason);
      assert.equal(deadline.readableCaptures, 1);
      assert.equal(deadline.captures, 2);
      assert.equal(deadline.waitedMs, 100);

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
    } finally {
      waitClock = undefined;
      expireNextCapture = false;
      vi.useRealTimers();
    }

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
  });
});

function androidFindAdbResult(
  args: string[],
  searchText: string,
  includeDuplicateAppsRow: boolean,
  ime: ReturnType<typeof createAndroidProviderShellState>,
): { stdout: string; stderr: string; exitCode: number } {
  const installed = trustedInstalledSnapshotHelperResult(args);
  if (installed) return installed;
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
