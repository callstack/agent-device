import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { formatPinnedRef, REF_PIN_SEPARATOR } from '@agent-device/kernel/snapshot';
import {
  CANDIDATE_REF_PREFIX,
  formatHumanError,
  formatTerminalError,
  registerRecoveryLink,
  type HumanErrorOptions,
} from './error.ts';

// `CANDIDATE_REF_PREFIX` reads the printed ref at the head of an ambiguity candidate
// line. It spells the kernel's pin grammar instead of importing it, because this module
// sits in the CLI façade's eager module closure (see `error.ts`). This test makes that
// freedom safe, the way `output-common.test.ts` binds `pinnedRefText`: the pattern must
// consume exactly what the kernel writer emits, and nothing else.
test('CANDIDATE_REF_PREFIX matches exactly the kernel owner form', () => {
  const pin = formatPinnedRef('@e4', 434592);
  assert.equal(CANDIDATE_REF_PREFIX.exec(pin)?.[1], 'e4');
  assert.equal(CANDIDATE_REF_PREFIX.exec(`${pin}  button "Submit"`)?.[1], 'e4');
  assert.equal(CANDIDATE_REF_PREFIX.exec('@e4  button "Submit"')?.[1], 'e4');
  // Text that is not a whole ref token keeps its description: `@e12-sales` names no ref.
  assert.equal(CANDIDATE_REF_PREFIX.test('@e12-sales'), false);
  assert.equal(CANDIDATE_REF_PREFIX.test('button @e4'), false);
  // A separator change must fail here, not silently stop matching.
  assert.ok(pin.includes(REF_PIN_SEPARATOR));
});

test('stripCandidateRef leaves an unref line intact and trims the ref away', () => {
  // Candidates whose text is identical after the ref leave nothing to choose by;
  // that refusal path is covered below through formatHumanError. A pin must not
  // survive the comparison, so these two read the same and are not named as a step.
  const err = new AppError('AMBIGUOUS_MATCH', 'Multiple candidates matched.', {
    candidates: ['@e2-s7 [button] "Follow"', '@e5 [button] "Follow"'],
    matches: 2,
    refsGeneration: 7,
  });
  const { summary, body } = formatHumanError(err);
  assert.match(summary, /Next: Multiple candidates matched\. Narrow the query/);
  assert.match(body.join('\n'), /Candidates:/);
});

test('formatHumanError renders a structured cause unconditionally', () => {
  const err = new AppError(
    'COMMAND_FAILED',
    'The daemon failed to fetch the app source',
    undefined,
    Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
      code: 'ECONNREFUSED',
    }),
  );

  const output = renderLines(err);

  assert.match(output, /Cause: ECONNREFUSED connect ECONNREFUSED 10\.0\.0\.1:443/);
});

function renderLines(err: AppError, options?: HumanErrorOptions): string {
  const { summary, body } = formatHumanError(err, options);
  return [summary, ...body].join('\n');
}

// --- ADR 0012 migration step 2: replay divergence compact text report ---

test('formatHumanError renders a compact divergence report unconditionally (not gated behind --debug)', () => {
  const err = new AppError(
    'REPLAY_DIVERGENCE',
    'Replay failed at step 2 (click "Save"): not hittable',
    {
      divergence: {
        version: 1,
        kind: 'action-failure',
        step: { index: 2, source: { path: '/tmp/flow.ad', line: 5 } },
        action: 'click "Save"',
        cause: { code: 'COMMAND_FAILED', message: 'not hittable' },
        screen: {
          state: 'available',
          refsGeneration: 3,
          refs: [{ ref: 'e5', role: 'button', label: 'Save' }],
        },
        suggestions: [
          { selector: 'id="save"', basis: 'id', ref: 'e5', role: 'button', label: 'Save' },
        ],
        suggestionCount: 1,
        resume: { allowed: false, reason: 'resume not yet supported' },
        // ADR 0012 decision 6: always present, and must survive every
        // projection — this is the "daemon text summary" (CLI) projection.
        repairHint: 'record-and-heal',
      },
    },
  );

  const output = renderLines(err);

  assert.match(output, /Divergence at step 2 \(\/tmp\/flow\.ad:5\)/);
  assert.match(output, /Screen: 1 actionable ref\(s\) captured \(refsGeneration 3\)/);
  assert.match(output, /@e5 \[button\] "Save"/);
  assert.match(output, /Suggestions:/);
  assert.match(output, /\[id\] "Save" id="save"/);
  assert.match(output, /Repair hint: record-and-heal/);
  // Not gated behind --debug: showDetails defaults to false/undefined here.
});

// --- #2560: run-level warnings ride the failed response to the human surface ---

test('formatHumanError renders run-level warnings carried in error details', () => {
  const err = new AppError('REPLAY_DIVERGENCE', 'Replay failed at step 2 (tapOn "Save")', {
    step: 2,
    warnings: ['Optional Maestro assertVisible skipped at line 1: no match', 7],
  });

  const output = renderLines(err);

  assert.match(
    output,
    /Error \(REPLAY_DIVERGENCE\)[\s\S]*^Warning: Optional Maestro assertVisible skipped at line 1: no match$/m,
  );
  assert.equal(output.includes('Warning: 7'), false);
});

test('formatHumanError prints no Warning lines without a warnings channel', () => {
  const err = new AppError('COMMAND_FAILED', 'tap failed');

  const output = renderLines(err);

  assert.equal(output.includes('Warning:'), false);
});

test('formatHumanError shows the alert and buttons an alert choice refusal names', () => {
  const err = new AppError('COMMAND_FAILED', 'alert accept recognized no button label', {
    reason: 'alert_button_not_found',
    alertTitle: '„Runner“ möchte dir Mitteilungen senden',
    alertButtons: ['Nicht erlauben', 'Erlauben'],
  });

  const output = renderLines(err);

  assert.match(output, /^Alert: „Runner“ möchte dir Mitteilungen senden$/m);
  assert.match(output, /^Buttons: "Nicht erlauben", "Erlauben"$/m);
});

test('formatHumanError shows the alert title when the refusal lists no enabled button', () => {
  const err = new AppError('COMMAND_FAILED', 'alert accept recognized no button label', {
    reason: 'alert_button_not_found',
    alertTitle: 'First confirmation',
    alertButtons: [],
  });

  const output = renderLines(err);

  assert.match(output, /^Alert: First confirmation$/m);
  assert.match(output, /^Buttons: none enabled$/m);
});

// --- #1597: AMBIGUOUS_MATCH candidates print unconditionally, capped at 5 ---

test('formatHumanError puts two or three distinguishable ambiguous candidates on the summary line', () => {
  const err = new AppError('AMBIGUOUS_MATCH', 'Selector matched 3 elements: text~="Save"', {
    matches: 3,
    refsGeneration: 7,
    candidates: ['@e2 [button] "Save"', '@e5 [button] "Save draft"', '@e9 [link] "Save as"'],
  });

  const { summary, body } = formatHumanError(err);

  // A reader that keeps one line (tail -1, head -1) still gets every ref it can act on.
  assert.match(
    summary,
    /Next: Act on one ref .*: @e2-s7 \[button\] "Save"; @e5-s7 \[button\] "Save draft"; @e9-s7 \[link\] "Save as"$/,
  );
  assert.equal(body.join('\n').includes('Candidates:'), false);
});

// Identical candidates leave nothing to choose by: naming them as the step would invite a guess.
test('formatHumanError keeps the narrowing hint when ambiguous candidates read the same', () => {
  const err = new AppError(
    'AMBIGUOUS_MATCH',
    'find matched 3 elements for text "Follow". Use a more specific locator or selector.',
    {
      matches: 3,
      candidates: ['@e2 [button] "Follow"', '@e5 [button] "Follow"', '@e9 [button] "Follow"'],
    },
  );

  const { summary, body } = formatHumanError(err);

  assert.match(summary, /Next: Multiple candidates matched\. Narrow the query/);
  assert.equal(summary.includes('Act on one ref'), false);
  assert.match(body.join('\n'), /Candidates:\n {2}@e2 \[button\] "Follow"/);
});

test('formatHumanError keeps the summary on one line when a candidate label has a newline', () => {
  const err = new AppError('AMBIGUOUS_MATCH', 'Selector matched 2 elements: text="Pay now"', {
    matches: 2,
    candidates: ['@e2 [button] "Pay\nnow"', '@e3 [link] "Pay\nnow"'],
  });

  const { summary } = formatHumanError(err);

  assert.equal(summary.includes('\n'), false);
  assert.match(summary, /@e2 \[button\] "Pay now"; @e3 \[link\] "Pay now"$/);
});

test('formatHumanError lists four or more ambiguous candidates in the body', () => {
  const candidates = [
    '@e2 [button] "A"',
    '@e3 [button] "B"',
    '@e4 [button] "C"',
    '@e5 [button] "D"',
  ];
  const err = new AppError('AMBIGUOUS_MATCH', 'Selector matched 4 elements: text="x"', {
    matches: 4,
    candidates,
    hint: 'Narrow the selector.',
  });

  const { summary, body } = formatHumanError(err);

  assert.match(summary, /Next: Narrow the selector\.$/);
  assert.match(body.join('\n'), /Candidates:\n {2}@e2 \[button\] "A"/);
});

// A candidate born stamped at an earlier epoch would paste into an immediate
// superseded refusal — the one outcome a suggested ref must not cause. The
// render chain re-pins every printed line to the generation the caller will
// face, the same answer the daemon issuance seam gives at production time.
test('formatHumanError re-pins a candidate born stamped at an earlier epoch', () => {
  const err = new AppError('AMBIGUOUS_MATCH', 'Selector matched 2 elements: text~="Save"', {
    matches: 2,
    refsGeneration: 750596,
    candidates: ['@e2-s750595 [button] "Save"', '@e5 [button] "Save draft"'],
  });

  const { summary } = formatHumanError(err);

  assert.match(summary, /@e2-s750596 \[button\] "Save"; @e5-s750596 \[button\] "Save draft"$/);
});

// A tie can span booted and shut-down devices, and an id picked without the
// state can aim at a device that cannot answer. Same `booted` term the device
// list prints.
test('formatHumanError prints the boot state of device candidates that reported one', () => {
  const err = new AppError('AMBIGUOUS_MATCH', '2 devices match this request equally.', {
    matches: 2,
    devices: [
      { id: 'emulator-5554', name: 'Pixel', booted: true },
      { id: 'Pixel_9_Pro_XL', name: 'Pixel 9 Pro XL', booted: false },
      { id: 'prov-1', name: 'Leased device' },
    ],
    hint: 'Retry with the id of the intended device.',
  });

  const output = renderLines(err);

  assert.match(output, / {2}emulator-5554 {2}Pixel {2}booted=true/);
  assert.match(output, / {2}Pixel_9_Pro_XL {2}Pixel 9 Pro XL {2}booted=false/);
  assert.match(output, / {2}prov-1 {2}Leased device$/);
});

test('formatHumanError keeps candidates of a non-ambiguity failure in the body', () => {
  const err = new AppError('COMMAND_FAILED', 'not hittable', {
    matches: 2,
    candidates: ['@e2 [button] "A"', '@e3 [button] "B"'],
    hint: 'Scroll it into view.',
  });

  const { summary, body } = formatHumanError(err);

  assert.match(summary, /Next: Scroll it into view\.$/);
  assert.match(body.join('\n'), /Candidates:/);
});

test('formatHumanError appends a "+N more" marker when candidates were capped', () => {
  const err = new AppError('AMBIGUOUS_MATCH', 'find matched 7 elements for text "Row". ...', {
    matches: 7,
    candidates: [
      '@e2 [button] "Row"',
      '@e3 [button] "Row"',
      '@e4 [button] "Row"',
      '@e5 [button] "Row"',
      '@e6 [button] "Row"',
    ],
  });

  const output = renderLines(err);

  assert.match(output, /@e6 \[button\] "Row"\n {2}\+2 more/);
});

// The device-domain resolvers (findBootedAppleSimulatorWithApp,
// -device/device-selection/dispatch-resolve) key their candidate list `devices`, so the CLI
// renders the udids the "pass --udid" hint asks for. The structured candidate
// view comes from @agent-device/kernel/errors and formatting stays local here.
test('formatHumanError lists device candidates for the device-domain resolvers', () => {
  const err = new AppError(
    'AMBIGUOUS_MATCH',
    'Multiple booted iOS simulators have com.example.app installed',
    {
      appTarget: 'com.example.app',
      devices: [
        { id: 'SIM-001', name: 'iPhone 17 Pro' },
        { id: 'SIM-002', name: 'iPhone 17' },
      ],
      hint: 'Pass --udid to select the intended simulator explicitly.',
    },
  );

  const output = renderLines(err);

  assert.match(output, /Devices:\n {2}SIM-001 {2}iPhone 17 Pro\n {2}SIM-002 {2}iPhone 17/);
  assert.equal(output.includes('[object Object]'), false);
});

test('formatHumanError shows an unavailable screen reason and omitted suggestions hint', () => {
  const err = new AppError('REPLAY_DIVERGENCE', 'Replay failed at step 1', {
    divergence: {
      version: 1,
      kind: 'action-failure',
      step: { index: 1, source: { path: '/tmp/flow.ad', line: 1 } },
      action: 'click "Save"',
      cause: { code: 'COMMAND_FAILED', message: 'not hittable' },
      screen: {
        state: 'unavailable',
        reason: 'capture-failed',
        hint: 'take a snapshot to observe the result.',
      },
      suggestions: [],
      suggestionCount: 2,
      resume: { allowed: false, reason: 'resume not yet supported' },
    },
  });

  const output = renderLines(err);

  assert.match(output, /Screen: unavailable \(capture-failed\)\. take a snapshot/);
  assert.match(output, /Suggestions: 2 available \(omitted at this response level/);
});

// --- the summary line: code, message, typed dispatch fact, Next step ---

test('formatHumanError states a possible dispatch and the observe-first step on one line', () => {
  const err = new AppError('COMMAND_FAILED', 'tap @e12: runner did not answer within 10s', {
    dispatched: 'unknown',
  });

  const { summary } = formatHumanError(err);

  assert.equal(
    summary,
    'Error (COMMAND_FAILED): tap @e12: runner did not answer within 10s. May have reached the device. Next: Run snapshot to check the screen before you retry. Read the diagnostics log for the failing step.',
  );
});

// Batch aggregation, the request ledger and replay projection can raise `dispatched` after the
// hint was resolved. The observe-first step comes from the final disclosure, not from the hint.
test('formatHumanError puts the observe-first step before a hint resolved under an earlier verdict', () => {
  const err = new AppError('DEVICE_IN_USE', 'Batch failed at step 2 (press): device busy', {
    hint: 'Retry once the device frees up.',
    dispatched: 'unknown',
  });

  assert.match(
    formatHumanError(err).summary,
    /May have reached the device\. Next: Run snapshot to check the screen before you retry\. Retry once the device frees up\.$/,
  );
});

test('formatHumanError states a proven non-dispatch and says nothing for an unclassified one', () => {
  const refused = formatHumanError(
    new AppError('SESSION_NOT_FOUND', 'No active session.', { dispatched: 'no' }),
  );
  assert.match(
    refused.summary,
    /^Error \(SESSION_NOT_FOUND\): No active session\. Not dispatched\. Next: Run open/,
  );

  const unclassified = formatHumanError(new AppError('COMMAND_FAILED', 'helper failed'));
  assert.equal(
    unclassified.summary,
    'Error (COMMAND_FAILED): helper failed. Next: Read the diagnostics log for the failing step.',
  );
});

test('formatHumanError prints the log path and never the diagnostic id', () => {
  const err = new AppError('COMMAND_FAILED', 'boom', {
    diagnosticId: 'diag-123',
    logPath: '/tmp/diag.ndjson',
  });

  const output = renderLines(err);

  assert.match(output, /^Log: \/tmp\/diag\.ndjson$/m);
  assert.equal(output.includes('diag-123'), false);
});

test('formatHumanError reports a remote record it could not fetch as an unavailable log', () => {
  const err = new AppError('COMMAND_FAILED', 'boom', { logPathUnavailable: 'fetch refused' });

  assert.match(renderLines(err), /^Log: unavailable \(fetch refused\)$/m);
});

test('formatHumanError keeps the summary on one bounded line and the full message in the body', () => {
  const longMessage = `first line\nsecond line ${'x'.repeat(400)}`;
  const { summary, body } = formatHumanError(new AppError('COMMAND_FAILED', longMessage));

  assert.equal(summary.includes('\n'), false);
  assert.match(summary, /^Error \(COMMAND_FAILED\): first line second line x+…/);
  assert.ok(summary.length < 600);
  assert.equal(body[0], `Message: ${longMessage}`);
});

test('formatHumanError adds the command synopsis to an INVALID_ARGS Next step', () => {
  const synopsis = 'agent-device press <x y|@ref|selector>';
  const generic = formatHumanError(new AppError('INVALID_ARGS', 'Missing target.'), { synopsis });
  assert.match(
    generic.summary,
    /Next: Fix the command arguments; run help <command> for usage\. Usage: agent-device press <x y\|@ref\|selector>$/,
  );

  const specific = formatHumanError(
    new AppError('INVALID_ARGS', 'Bad pair.', { hint: 'Use --serial for Android.' }),
    { synopsis },
  );
  assert.match(specific.summary, /Next: Use --serial for Android\. Usage: agent-device press /);

  const notArgs = formatHumanError(new AppError('COMMAND_FAILED', 'boom'), { synopsis });
  assert.equal(notArgs.summary.includes('Usage:'), false);
});

const ACCOUNT_REFUSAL = new AppError(
  'ACCOUNT_ACTION_REQUIRED',
  'Finish billing account setup before you can start a session.',
  {
    reason: 'setup_required',
    hint: 'Open https://cloud.example/app/settings to finish setup, then try again.',
    logPath: '/tmp/req.ndjson',
  },
);
const TERMINAL_NEXT =
  'Finish setup, then run the command again:\nhttps://cloud.example/app/settings';

test('formatTerminalError puts the code, the Next step and each link on separate plain lines', () => {
  const { lines, log } = formatTerminalError(ACCOUNT_REFUSAL, { next: TERMINAL_NEXT });

  assert.deepEqual(lines, [
    'Error: Finish billing account setup before you can start a session.',
    'Code: ACCOUNT_ACTION_REQUIRED (setup_required)',
    'Next: Finish setup, then run the command again:',
    '  https://cloud.example/app/settings',
  ]);
  assert.equal(log, 'Log: /tmp/req.ndjson');
  assert.equal(`${lines.join('\n')}${log}`.includes('\u001b'), false);
});

test('formatTerminalError keeps the lines of a message apart and the summary on one line', () => {
  const error = new AppError(
    'COMMAND_FAILED',
    'Build failed. a.swift:1: error: one\r\n\n  b.swift:2: error: two\u001b[2J\nNext: not a step',
    { hint: 'Fix the errors.' },
  );

  assert.deepEqual(formatTerminalError(error, { styled: true }).lines.slice(1), [
    String.raw`    b.swift:2: error: two\u001b[2J`,
    '  Next: not a step',
    'Code: COMMAND_FAILED',
    'Next: Fix the errors.',
  ]);
  assert.equal(formatTerminalError(error).lines[0], 'Error: Build failed. a.swift:1: error: one');
  assert.match(
    formatHumanError(error).summary,
    /one b\.swift:2: error: two\S* Next: not a step\. /,
  );
});

test('formatTerminalError makes a registered recovery link an OSC 8 link and dims the log line', () => {
  const url = registerRecoveryLink('https://cloud.example/app/settings');
  const { lines, log } = formatTerminalError(ACCOUNT_REFUSAL, {
    styled: true,
    next: TERMINAL_NEXT,
  });

  assert.ok(lines[0]!.includes('\u001b[31m'), 'the Error label is red');
  assert.equal(lines[3], `  \u001b]8;;${url}\u001b\\\u001b[4m${url}\u001b[24m\u001b]8;;\u001b\\`);
  assert.equal(log, '\u001b[2mLog: /tmp/req.ndjson\u001b[22m');
});

test('formatTerminalError links only the recovery step, never server text, even with the same URL', () => {
  const linked = registerRecoveryLink('https://cloud.example/app/billing#top-up');
  const { lines } = formatTerminalError(
    new AppError('ACCOUNT_ACTION_REQUIRED', `Top up at ${linked} to continue.`, {
      hint: `Read https://docs.example/a_(b) and top up at ${linked}.`,
    }),
    { styled: true, next: `Top up the balance, then run the command again:\n${linked}` },
  );
  const link = `\u001b]8;;${linked}\u001b\\`;

  assert.equal(lines[0]!.includes(link), false, 'the server message stays plain');
  assert.equal(lines.join('\n').includes('\u001b]8;;https://docs.example'), false);
  assert.ok(lines.at(-1)!.includes(link), 'the recovery step links the whole registered URL');
});

test('formatTerminalError leaves a registered URL plain in a hint it did not phrase', () => {
  const linked = registerRecoveryLink('https://cloud.example/app/settings');
  const { lines } = formatTerminalError(
    new AppError('ACCOUNT_ACTION_REQUIRED', 'Finish setup.', {
      hint: `Open ${linked} to finish setup, then try again.`,
    }),
    { styled: true },
  );

  assert.equal(lines.join('\n').includes('\u001b]8;;'), false);
});

test('formatTerminalError escapes control characters before it adds its own styling', () => {
  const { lines } = formatTerminalError(
    new AppError('COMMAND_FAILED', 'bad\u001b[2Jtext', { hint: 'Open https://x.example/\u0007a' }),
    { styled: true },
  );

  assert.equal(lines[0]!.includes('\u001b[2J'), false);
  assert.equal(lines.join('\n').includes('\u0007'), false);
});

test('formatTerminalError adds a usage line only to an argument error', () => {
  const synopsis = 'agent-device connect cloud';
  const balance = formatTerminalError(
    new AppError('ACCOUNT_ACTION_REQUIRED', 'The cloud balance is too low.'),
    { synopsis },
  );
  assert.equal(balance.lines.join('\n').includes('Usage:'), false);
  const args = formatTerminalError(new AppError('INVALID_ARGS', 'Missing target.'), { synopsis });
  assert.equal(args.lines.at(-1), `  Usage: ${synopsis}`);
});

test('formatHumanError and formatTerminalError render changing nodes from wait stable timeouts', () => {
  const err = new AppError('COMMAND_FAILED', 'wait timed out waiting for a stable UI', {
    reason: 'wait_stable_timeout',
    changingNodes: [{ label: '00:04' }, { label: 'Loading\n40%' }],
  });

  const human = formatHumanError(err, { reader: 'model' });
  assert.deepEqual(human.body, ['Changing nodes:', '  "00:04"', '  "Loading 40%"']);

  const terminal = formatTerminalError(err);
  assert.ok(terminal.lines.includes('Changing nodes:'));
  assert.ok(terminal.lines.includes('  "00:04"'));
  assert.ok(terminal.lines.includes('  "Loading 40%"'));
});
