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
import { makeTempWorkspace } from '@agent-device/test-kit';
import { installIsolatedCliTestEnv } from '../../../src/__tests__/cli-test-env.ts';
import { runCliCapture } from '../../../src/__tests__/cli-capture.ts';
import { createCommandToolExecutor } from '../../../src/mcp/command-tools.ts';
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

  test('every command answers a missing element with one reason, through --json and MCP', async ({
    onTestFinished,
  }) => {
    const { home, project } = makeTempWorkspace();
    const restoreEnv = installIsolatedCliTestEnv({
      HOME: home,
      USERPROFILE: home,
      AGENT_DEVICE_STATE_DIR: daemon.stateDir,
      AGENT_DEVICE_DAEMON_TRANSPORT: 'http',
    });
    onTestFinished(restoreEnv);
    const mcp = createCommandToolExecutor({ structuredContent: 'always' });
    const selector = 'label="Nowhere"';
    const query = { locator: 'label' as const, query: 'Nowhere' };
    const selectorMiss = `Selector did not match: ${selector}`;
    const rows = [
      ['is', ['visible', selector], { predicate: 'visible', selector }, false, selectorMiss],
      ['is', ['exists', selector], { predicate: 'exists', selector }, false, selectorMiss],
      ['get', ['text', selector], { format: 'text', selector }, false, selectorMiss],
      ['find', ['label', 'Nowhere', 'exists'], { ...query, action: 'exists' }, false],
      ['find', ['label', 'Nowhere', 'get', 'text'], { ...query, action: 'getText' }, false],
      ['find', ['label', 'Nowhere', 'get', 'attrs'], { ...query, action: 'getAttrs' }, false],
      ['find', ['label', 'Nowhere'], query, true],
      ['find', ['label', 'Nowhere', 'focus'], { ...query, action: 'focus' }, true],
    ] as const;

    for (const [command, args, input, acts, message = 'find did not match any element'] of rows) {
      const label = `${command} ${args.join(' ')}`;
      const cli = await runCliCapture(
        [command, ...args, '--json', '--session', 'default', '--serial', selection.serial],
        {
          cwd: project,
          env: { HOME: home, AGENT_DEVICE_STATE_DIR: daemon.stateDir },
          useRealDaemonClient: true,
        },
      );
      const tool = await mcp.execute(command, { ...input, ...selection, session: 'default' });
      for (const error of [JSON.parse(cli.stdout).error, tool.structuredContent]) {
        assert.equal(error?.code, 'COMMAND_FAILED', `${label} ${JSON.stringify(error)}`);
        assert.equal(error?.message, message, label);
        assert.equal(error?.details?.reason, 'selector_not_found', label);
      }
      if (acts) {
        assert.match(JSON.stringify(tool.structuredContent), /"dispatched":"no"/, label);
        continue;
      }
      // Following a read's hint must not tap: the only `find` it may suggest is the list.
      const hint = tool.structuredContent?.hint;
      assert.ok(typeof hint === 'string', label);
      assert.doesNotMatch(hint, /\bfind (?!text "<text>" list)/, label);
    }

    const list = await daemon
      .client()
      .interactions.find({ ...query, action: 'list', ...selection });
    assert.deepEqual(list.matches, []);
  });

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
