import { test } from 'vitest';
import assert from 'node:assert/strict';
import { runCliCapture } from './cli-capture.ts';

test('help appstate prints command help and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'appstate']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /Show foreground app\/activity/);
  assert.doesNotMatch(result.stdout, /Command flags:/);
  assert.doesNotMatch(result.stdout, /Global flags:/);
  assert.doesNotMatch(result.stdout, /Global Flags:/);
});

test('help longpress prints command help and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'longpress']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /Usage:\n {2}agent-device longpress <x y\|@ref\|selector> \[durationMs\]/,
  );
});

test('help long-press resolves to longpress help and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'long-press']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /Usage:\n {2}agent-device longpress <x y\|@ref\|selector> \[durationMs\]/,
  );
  assert.doesNotMatch(result.stdout, /agent-device long-press/);
});

test('appstate --help prints command help and skips daemon dispatch', async () => {
  const result = await runCliCapture(['appstate', '--help']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /Usage:\n {2}agent-device appstate/);
  assert.doesNotMatch(result.stdout, /Global flags:/);
  assert.doesNotMatch(result.stdout, /Global Flags:/);
});

test('help logs discloses the physical iOS device relaunch on start and app end on stop', async () => {
  const result = await runCliCapture(['help', 'logs']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /On iOS physical devices, starting the stream relaunches the session app and reports relaunched: true, and stopping the stream ends the app\./,
  );
});

test('prepare help documents iOS runner CI setup', async () => {
  const result = await runCliCapture(['help', 'prepare']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.ok(
    result.stdout.includes(
      'prepare ios-runner (--platform ios|macos | --build-only [--platform ios])',
    ),
  );
  assert.match(result.stdout, /run --build-only before boot/);
  assert.match(result.stdout, /health-checks the XCTest runner/);
  assert.match(result.stdout, /after boot\/install and before replay\/test/);
});

test('connect help documents cloud auth environment origins', async () => {
  const result = await runCliCapture(['help', 'connect']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /AGENT_DEVICE_CLOUD_BASE_URL/);
  assert.match(result.stdout, /\bAGENT_DEVICE_CLOUD_API_KEY\b/);
  assert.match(result.stdout, /AGENT_DEVICE_CLOUD_API_KEY_ORIGIN/);
  assert.match(result.stdout, /AGENT_DEVICE_DAEMON_AUTH_TOKEN/);
});

test('help react-devtools prints agent workflow topic and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'react-devtools']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /^agent-device \S+ — react-devtools/);
  assert.match(result.stdout, /React Native internals the accessibility tree cannot show/);
  assert.match(result.stdout, /agent-device react-devtools inspect <@ref\|Name>/);
  assert.match(result.stdout, /agent-device react-devtools profile start/);
});

test('help workflow prints the compact workflow card with a version header and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /^agent-device \S+ — workflow/);
  assert.ok(
    Buffer.byteLength(result.stdout, 'utf8') < 9100,
    `help workflow should stay close to the compact-card size target, was ${Buffer.byteLength(result.stdout, 'utf8')} bytes`,
  );
  assert.match(result.stdout, /open -> snapshot -i -> settle -> verify -> close loop/);
  assert.match(result.stdout, /no CSS selectors/);
  assert.match(result.stdout, /help scripting/);
  assert.match(result.stdout, /help gestures/);
  assert.match(result.stdout, /Selection: explicit --device\/--udid\/--serial/);
  assert.match(result.stdout, /--platform\/--target only filter/);
  assert.match(result.stdout, /bounded retry selectors/);
});

test('help workflow encourages chaining confident steps and requires the end state to be on screen', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /Chain confident consecutive steps with &&/);
  assert.match(result.stdout, /Fall back to one command at a time when a step is uncertain/);
  assert.match(
    result.stdout,
    /confirm the requested end state is actually visible on the current screen, scrolling it into view if needed/,
  );
  assert.match(result.stdout, /get text alone, or stopping one screen early, is not enough/);
});

test('help workflow preserves known device workaround guidance', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /snapshot -i/);
  assert.match(result.stdout, /@Label_Name/);
  assert.match(result.stdout, /press @e12/);
  assert.match(result.stdout, /Legend:/);
  assert.match(result.stdout, /--delay-ms/);
  assert.match(result.stdout, /Never open artifact paths or invent package ids/);
  assert.match(
    result.stdout,
    /iOS paste-prompt limits and Android IME\/handwriting capture quirks/,
  );
});

test('help workflow documents the selector disambiguation policy (#1037)', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /collapse an ancestor chain only when it resolves to one actionable node/,
  );
  assert.match(result.stdout, /non-hittable iOS app root yields to its matched control/);
  assert.match(result.stdout, /Distinct subtrees fail with AMBIGUOUS_MATCH/);
  assert.match(result.stdout, /geometry never chooses a winner/);
  assert.match(result.stdout, /Retry a printed ref/);
  assert.match(result.stdout, /targetHittable: false/);
});

test('help workflow documents open/close/relaunch runner guarantees as lifecycle facts (#1051)', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /Lifecycle facts \(trust these instead of probing\)/);
  assert.match(result.stdout, /idempotent-foreground/);
  assert.match(result.stdout, /already owned by another agent-device daemon/);
  assert.match(result.stdout, /Env vars: help physical-device/);
});

test('help workflow advertises open returning the snapshot and snapshot -i --actions', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /open <app\|url> returns the snapshot; --no-snapshot skips it\. Selection: explicit --device\/--udid\/--serial/,
  );
  assert.match(
    result.stdout,
    /iOS merged: child ref => press it; else press parent @ref --settle\. Names are not selectors/,
  );
});

test('help physical-device documents the runner/daemon lifecycle detail moved out of workflow (#1051)', async () => {
  const result = await runCliCapture(['help', 'physical-device']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stdout,
    /one simctl launch --terminate-running-process call instead of a separate terminate-then-launch/,
  );
  assert.match(
    result.stdout,
    /keeps a healthy iOS simulator XCTest runner warm by default so the next open on that simulator \(same udid in the same simulator set\) skips the runner build/,
  );
  assert.match(result.stdout, /its device lease ends on close/);
  assert.match(result.stdout, /keeps the runner of a CoreDevice iPhone or iPad in the same way/);
  assert.match(result.stdout, /AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS/);
  assert.match(
    result.stdout,
    /self-exits after an idle window \(default 5 minutes, matching the runner idle-stop default\)/,
  );
  assert.match(result.stdout, /AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS/);
  assert.match(
    result.stdout,
    /a stale iOS runner lease — its owner process dead, or its AGENT_DEVICE_STATE_DIR deleted — is reclaimed automatically/i,
  );
  assert.match(
    result.stdout,
    /A live owner's runner is also reclaimed when the requesting daemon holds the host-global device claim/,
  );
});

test('help workflow documents ref lifetime and snapshot diff guarantees (#1051)', async () => {
  const result = await runCliCapture(['help', 'workflow']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /open\/--relaunch clears the stored snapshot outright/);
  assert.match(result.stdout, /initializes the baseline \(zero changes\) instead of failing/);
});

test('help scripting documents replay divergence/resume and wait polling guarantees (#1051)', async () => {
  const result = await runCliCapture(['help', 'scripting']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /REPLAY_DIVERGENCE with a bounded report/);
  assert.match(result.stdout, /replay --from <n> --plan-digest <sha256>/);
  assert.match(result.stdout, /resume never re-executes skipped steps/);
});

test('help gestures prints the multi-touch topic and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'gestures']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.stdout, /^agent-device \S+ — gestures/);
  assert.match(result.stdout, /agent-device gesture transform 200 420 80 -40 2 35 700/);
});

// Reading `help gestures` to find the pull-to-refresh command costed a 7 KB read in every run:
// the answer was in the last half of the topic. It must lead, and `help scroll` must answer it.
test('help gestures names scroll refresh as pull to refresh in its first lines', async () => {
  const result = await runCliCapture(['help', 'gestures']);
  const firstLines = result.stdout.split('\n').slice(0, 5).join('\n');
  assert.match(firstLines, /Pull to refresh is agent-device scroll refresh/);
});

test('help scroll names pull to refresh in its first lines', async () => {
  const result = await runCliCapture(['help', 'scroll']);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  const firstLines = result.stdout.split('\n').slice(0, 5).join('\n');
  assert.match(firstLines, /refresh is pull-to-refresh/);
});

test('help unknown command prints error plus root decision card and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'not-a-command']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stderr,
    /Error \(INVALID_ARGS\): Unknown command\. Next: Fix the command arguments; run help <command> for usage\.\n/,
  );
  assert.match(result.stdout, /All \d+ commands: agent-device help commands/);
  assert.match(result.stdout, /When starting a task with a known app/);
  assert.doesNotMatch(result.stdout, /Global Flags:/);
});

// The measured waste: `agent-device reload --help` printed an unrelated suggestion plus the whole
// root help, about 3 KB per hit. A confident suggestion replaces the dump with one pointer line.
for (const argv of [
  ['help', 'reload'],
  ['reload', '--help'],
  ['help', 'restart'],
]) {
  test(`${argv.join(' ')} answers with the relaunch and metro reload shapes in a short read`, async () => {
    const result = await runCliCapture(argv);
    assert.equal(result.code, 1);
    assert.equal(result.calls.length, 0);
    assert.match(
      result.stderr,
      /Unknown command\. Did you mean open <app> --relaunch \(or metro reload\)\?/,
    );
    assert.doesNotMatch(result.stderr, /record/);
    assert.doesNotMatch(result.stdout, /All \d+ commands: agent-device help commands/);
    assert.match(result.stdout, /agent-device --help/);
    const bytes = Buffer.byteLength(`${result.stdout}${result.stderr}`);
    assert.ok(bytes <= 400, `expected at most 400 bytes of output, got ${bytes}`);
  });
}

test('help with a single nearest name stays short; several candidates keep the root card', async () => {
  const single = await runCliCapture(['help', 'presss']);
  assert.match(single.stderr, /Did you mean press\?/);
  assert.doesNotMatch(single.stdout, /All \d+ commands:/);
  const several = await runCliCapture(['help', 'scr']);
  assert.match(several.stderr, /one of: scroll, screenshot/);
  assert.match(several.stdout, /All \d+ commands: agent-device help commands/);
});

test('the bare reload command fails in the parser with the same short hint', async () => {
  const result = await runCliCapture(['reload']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /Did you mean open <app> --relaunch \(or metro reload\)\?/);
  assert.doesNotMatch(result.stdout, /All \d+ commands:/);
});

test('unknown command --help prints error plus root decision card and skips daemon dispatch', async () => {
  const result = await runCliCapture(['not-a-command', '--help']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stderr,
    /Error \(INVALID_ARGS\): Unknown command\. Next: Fix the command arguments; run help <command> for usage\.\n/,
  );
  assert.match(result.stdout, /All \d+ commands: agent-device help commands/);
});

test('runtime command is rejected before daemon dispatch', async () => {
  const result = await runCliCapture(['runtime', 'show']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /Error \(INVALID_ARGS\): runtime command was removed/);
});

test('help rejects multiple positional commands and skips daemon dispatch', async () => {
  const result = await runCliCapture(['help', 'appstate', 'extra']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /Error \(INVALID_ARGS\): help accepts at most one command/);
});

test('tap dispatches as press with positionals and flags preserved', async () => {
  const result = await runCliCapture(['tap', '@e3', '--json']);
  assert.doesNotMatch(result.stderr, /Unknown command/);
  // Canonicalization: the daemon call must record press, never tap.
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.command, 'press');
  assert.deepEqual(result.calls[0]?.positionals, ['@e3']);
});

test('relaunch dispatches as open with the relaunch flag injected', async () => {
  const result = await runCliCapture(['relaunch', 'com.example.app', '--json']);
  assert.doesNotMatch(result.stderr, /Unknown command/);
  // Canonicalization: the daemon call must record open, never relaunch.
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.command, 'open');
  assert.deepEqual(result.calls[0]?.positionals, ['com.example.app']);
  assert.equal(result.calls[0]?.flags?.relaunch, true);
});

test('launch dispatches as a plain open without forcing a relaunch', async () => {
  const result = await runCliCapture(['launch', 'com.example.app', '--json']);
  assert.doesNotMatch(result.stderr, /Unknown command/);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.command, 'open');
  assert.deepEqual(result.calls[0]?.positionals, ['com.example.app']);
  assert.notEqual(result.calls[0]?.flags?.relaunch, true);
});

test('rotate fails with a migration message pointing to orientation', async () => {
  const result = await runCliCapture(['rotate', 'landscape-left']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /rotate was renamed to orientation/);
});

test.each([['text', 'OTP'], ['role="button" label="Continue"']])(
  'wait with --timeout sends the trailing timeout after %s',
  async (...target) => {
    const result = await runCliCapture(['wait', ...target, '--timeout', '20000']);
    assert.equal(result.code, null);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0]?.command, 'wait');
    assert.equal(result.calls[0]?.positionals.at(-1), '20000');
  },
);

test('a command without a refused-flag hint keeps the generic error', async () => {
  const result = await runCliCapture(['help', 'wait', '--timeout', '20000']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /Flag --timeout is not supported for command help\./);
  assert.doesNotMatch(result.stderr, /after the wait target/);
});

test('wait absent text forwards absent text positionals', async () => {
  const result = await runCliCapture(['wait', 'absent', 'text', 'Refreshing content']);
  assert.equal(result.code, null);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]?.command, 'wait');
  assert.deepEqual(result.calls[0]?.positionals, ['absent', 'text', 'Refreshing content']);
});

test('wait absent explains exact text selectors for text "Refreshing content"', async () => {
  const result = await runCliCapture(['wait', 'absent', 'text "Refreshing content"']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /wait absent 'text="Refreshing content"'/);
  assert.match(result.stderr, /wait absent text/i);
  assert.match(result.stderr, /substring/i);
});

// From #1052 (credit: @vku2018): the alias must compose with the bare-ref
// hint — `tap e3` normalizes to press, then gets the @e3 suggestion.
test('tap with a bare ref gets the @ref hint, not an unknown-command error', async () => {
  const result = await runCliCapture(['tap', 'e3', '--session', 'foo']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(result.stderr, /Did you mean "@e3"\?/);
  assert.doesNotMatch(result.stderr, /Unknown command/);
});

// Regression coverage for #1036 (moved off `tap` when it became an alias):
// unknown commands must be reported before per-command flag validation.
test('unknown command with flags reports unknown command before flag validation', async () => {
  const result = await runCliCapture(['bogus-cmd', 'e3', '--session', 'foo']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stderr,
    /Error \(INVALID_ARGS\): Unknown command\. Next: Fix the command arguments; run help <command> for usage\.\n/,
  );
  assert.doesNotMatch(result.stderr, /not supported for command/);
});

test('unknown command without flags reports unknown command', async () => {
  const result = await runCliCapture(['bogus-cmd', 'e3']);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 0);
  assert.match(
    result.stderr,
    /Error \(INVALID_ARGS\): Unknown command\. Next: Fix the command arguments; run help <command> for usage\.\n/,
  );
});

test('help accepts device selection flags and rejects unrelated flags', async () => {
  for (const args of [
    ['help'],
    ['help', 'gestures'],
    ['--help'],
    ['appstate', '--help'],
    ['web', '--help'],
  ]) {
    const baseline = await runCliCapture(args);
    for (const flags of [
      ['--platform', 'ios', '--udid', 'X'],
      ['--platform', 'web'],
      ['--device', 'phone', '--serial', 'X', '--session', 's', '--target', 'mobile'],
    ]) {
      const result = await runCliCapture([...args, ...flags]);
      assert.equal(result.code, baseline.code);
      assert.equal(result.stdout, baseline.stdout);
      assert.equal(result.calls.length, 0);
    }
  }
  const invalid = await runCliCapture(['help', 'gestures', '--timeout', '5']);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.calls.length, 0);
  assert.match(invalid.stderr, /not supported for command help/);
});

test('help ignores invalid environment defaults', async () => {
  for (const args of [
    ['help', 'gestures'],
    ['appstate', '--help'],
  ]) {
    const baseline = await runCliCapture(args);
    const result = await runCliCapture(args, { env: { AGENT_DEVICE_PLATFORM: 'bogus' } });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, baseline.stdout);
    assert.equal(result.calls.length, 0);
  }
});
