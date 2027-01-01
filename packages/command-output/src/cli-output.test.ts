import type { AuditSnapshotCommandResult } from '@agent-device/contracts/capture';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { describe, expect, test, vi } from 'vitest';
import { escapeTerminalText } from '@agent-device/kernel/redaction';
import { findCommandMetadata, listCommandMetadata } from '@agent-device/command-surface';
import { listCliOutputFormatters } from './cli-output.ts';
import { formatCliOutput } from './index.ts';
import { responseWarningRoute } from './output-common.ts';
import type { CommandName } from '@agent-device/command-surface';

bindTestCommandHost();

/**
 * #2682: one dispatcher, one warning rule. Every command that renders text owes the agent the
 * response's `Warning:` lines, and the ONLY way a command keeps them off stdout is the
 * `parseableOutput` trait on its own descriptor, because its stdout is the value a caller pipes.
 * A command added tomorrow inherits the rule; a command that wants out has to say so here.
 */
const REPAIR_WARNING =
  'The session app was not foreground when this command arrived (prior state runningBackground), ' +
  'so the runner activated it before answering (reason stale_target).';

const PARSEABLE_OUTPUT_COMMANDS = [
  'clipboard',
  'find',
  'get',
  'record',
] as const satisfies readonly CommandName[];

const FORMATTER_COMMANDS = [
  'action-button',
  'alert',
  'app-switcher',
  'apps',
  'appstate',
  'artifacts',
  'audio',
  'audit',
  'back',
  'batch',
  'boot',
  'capabilities',
  'click',
  'clipboard',
  'close',
  'debug',
  'devices',
  'doctor',
  'events',
  'fill',
  'find',
  'fold',
  'gesture',
  'get',
  'hardware-button',
  'home',
  'hover',
  'install',
  'install-from-source',
  'is',
  'keyboard',
  'lock-screen',
  'logs',
  'longpress',
  'media',
  'metro',
  'network',
  'open',
  'orientation',
  'perf',
  'prepare',
  'press',
  'record',
  'reinstall',
  'replay',
  'scroll',
  'session',
  'settings',
  'shake',
  'shutdown',
  'snapshot',
  'swipe',
  'telephony',
  'tv-remote',
  'viewport',
  'voiceover',
  'wait',
] as const satisfies readonly CommandName[];

async function render(name: CommandName, result: unknown, input = {}) {
  const output = await formatCliOutput({
    env: process.env,
    stderrIsTTY: false,
    name,
    input,
    result,
  });
  expect(output, `${name} renders no CLI output`).toBeDefined();
  return output!;
}

/**
 * The table: what each formatter owes, asserted against every formatter the registry exposes. Each
 * payload is the shape that command's response really has, so a formatter cannot pass by ignoring a
 * synthetic one. `apps`/`devices` answer with a bare array, which is why they are marked `warns:
 * false`: the daemon has no warnings channel onto an array payload — a fact the table names instead
 * of hiding behind a skipped assertion.
 */
const RESPONSE_FIXTURES: Partial<Record<CommandName, unknown>> = {
  apps: ['com.example.app'],
  artifacts: { source: 'daemon', artifacts: [], message: 'No daemon artifacts.' },
  audit: {
    guidance: {},
    findings: [],
    checks: { snapshot: 'complete' },
    limitations: [],
  } satisfies AuditSnapshotCommandResult,
  batch: { executed: 0, total: 0, totalDurationMs: 5, results: [] },
  capabilities: { device: { name: 'iPhone' }, availableCommands: [] },
  debug: {
    outPath: '/tmp/debug.crash',
    message: 'Crash read',
    crash: { topFrames: [], findings: [] },
    matchedImages: [],
  },
  devices: [],
  session: { sessions: [] },
  voiceover: { enabled: true, speech: 'Page 1' },
};

type RenderCase = { name: CommandName; response: unknown; warns: boolean };

const RENDER_CASES: RenderCase[] = FORMATTER_COMMANDS.map((name) => {
  const fixture = RESPONSE_FIXTURES[name] ?? { message: 'done' };
  return {
    name,
    response: Array.isArray(fixture) ? fixture : { ...fixture, warnings: [REPAIR_WARNING] },
    warns: !Array.isArray(fixture),
  };
});

test('the parseable-output set is exactly the declared exceptions', () => {
  expect(
    FORMATTER_COMMANDS.filter(
      (name) => responseWarningRoute(findCommandMetadata(name)) === 'stderr',
    ),
  ).toEqual([...PARSEABLE_OUTPUT_COMMANDS].sort());
});

test('every command with a dedicated text response retains its dispatcher binding', () => {
  expect(Object.keys(listCliOutputFormatters()).sort()).toEqual(FORMATTER_COMMANDS);
});

/**
 * The commands with no formatter answer through the CLI's generic path, which routes the same way.
 * None of them may declare `parseableOutput`, because that path has no second stream to split — if
 * one ever does, it owes its own printer instead of silently losing the disclosure.
 */
test('a command with no formatter never opts out of stdout', () => {
  const allCommands = listCommandMetadata().map((metadata) => metadata.name);
  const withoutFormatter = allCommands.filter(
    (name) => !(FORMATTER_COMMANDS as readonly CommandName[]).includes(name),
  );
  expect(withoutFormatter.length).toBeGreaterThan(0);
  expect(
    withoutFormatter.filter((name) => responseWarningRoute(findCommandMetadata(name)) === 'stderr'),
  ).toEqual([]);
});

describe('the dispatcher appends the response warnings for every formatter', () => {
  for (const testCase of RENDER_CASES) {
    const parseable = (PARSEABLE_OUTPUT_COMMANDS as readonly string[]).includes(testCase.name);
    const outcome = parseable
      ? 'keeps stdout as the value and warns on stderr'
      : testCase.warns
        ? 'warns on stdout'
        : 'has no warnings channel on its array payload';
    test(`${testCase.name} ${outcome}`, async () => {
      const output = await render(testCase.name, testCase.response as Record<string, unknown>);
      if (!testCase.warns) {
        expect(output.stderr ?? '').not.toContain(REPAIR_WARNING);
        return;
      }
      if (parseable) {
        expect(output.text ?? '').not.toContain(REPAIR_WARNING);
        expect(output.stderr ?? '').toContain(`Warning: ${REPAIR_WARNING}`);
      } else {
        // A report builder may already print the warning inside its own report; what no command may
        // do is drop it, or put it on a stream its reader is not watching.
        expect(output.text ?? '').toContain(REPAIR_WARNING);
        expect(output.stderr ?? '').not.toContain(REPAIR_WARNING);
      }
    });
  }
});

/**
 * A real reachable `get text` request: the CLI reader always produces `format`, so this is the input
 * the formatter actually receives after a capture repaired foreground. stdout stays the value a
 * caller can pipe; the disclosure is still there, on stderr, exactly once.
 */
describe('get text after a foreground repair', () => {
  const repaired = {
    text: 'General',
    node: { type: 'Cell', label: 'General' },
    warnings: [REPAIR_WARNING],
  };

  test('format text prints the value alone and warns once on stderr', async () => {
    const output = await render('get', repaired, { format: 'text', target: { ref: '@e1' } });
    expect(output.text).toBe('General');
    expect(output.stderr).toBe(`Warning: ${REPAIR_WARNING}\n`);
  });

  test('format attrs keeps its JSON parseable and warns once on stderr', async () => {
    const output = await render('get', repaired, { format: 'attrs', target: { ref: '@e1' } });
    expect(() => JSON.parse(String(output.text))).not.toThrow();
    expect(String(output.stderr?.match(/Warning:/g)?.length)).toBe('1');
  });

  test('a read that repaired nothing stays silent on both streams', async () => {
    const output = await render(
      'get',
      { text: 'General' },
      { format: 'text', target: { ref: '@e1' } },
    );
    expect(output.text).toBe('General');
    expect(output.stderr).toBeUndefined();
  });
});

/**
 * `find` shares `get`'s stdout rule, which is why `find <x> get text` and `get text` agree, while the
 * narration commands (`is`, `wait`) keep the warning on stdout after their own line.
 */
describe('the two stdout contracts in one run', () => {
  test('find get text keeps the value on stdout like get text does', async () => {
    const output = await render(
      'find',
      { text: 'General', warnings: [REPAIR_WARNING] },
      { query: 'General' },
    );
    expect(output.text).toBe('General');
    expect(output.stderr).toContain(`Warning: ${REPAIR_WARNING}`);
  });

  test('find focus/type routes a non-hittable target hint through warnings without polluting stdout', async () => {
    const hint =
      'The resolved element reports hittable: false, so this focus may have had no visible effect.';
    const output = await render(
      'find',
      { message: 'Focused (60, 40)', x: 60, y: 40, targetHittable: false, hint },
      { query: 'Continue', action: 'focus' },
    );
    expect(output.text).toBe('Focused (60, 40)');
    expect(output.stderr).toBe(`Warning: ${hint}\n`);
  });

  test.each([{ targetHittable: false }, {}])(
    'press prints one warning for a disabled target, with %o',
    async (hittable) => {
      const hint = 'The target is disabled, so the app may have ignored this touch.';
      const output = await render('press', {
        message: 'Tapped (10, 20)',
        ...hittable,
        warningReason: 'target_disabled',
        hint,
      });
      expect(output.text).toBe(`Tapped (10, 20)\nWarning: ${hint}`);
    },
  );

  test('is prints the disclosure after its verdict on stdout', async () => {
    const output = await render(
      'is',
      { predicate: 'visible', result: true, warnings: [REPAIR_WARNING] },
      {
        predicate: 'visible',
        selector: 'label="General"',
      },
    );
    expect(output.text).toBe(`Passed: is visible\nWarning: ${REPAIR_WARNING}`);
  });

  test('press keeps an Android permission-dialog warning on stdout after its tap line', async () => {
    const permissionWarning =
      'press id="request-mic" opened an Android permission dialog ' +
      '(com.google.android.permissioncontroller) over com.example.app.';
    const output = await render('press', {
      message: 'Tapped (278, 817)',
      x: 278,
      y: 817,
      warning: permissionWarning,
    });
    expect(output.text).toBe(`Tapped (278, 817)\nWarning: ${permissionWarning}`);
  });

  test('wait prints the disclosure after its own line on stdout', async () => {
    const output = await render('wait', {
      message: 'Text "Receipt" appeared',
      warnings: [REPAIR_WARNING],
    });
    expect(output.text).toBe(`Text "Receipt" appeared\nWarning: ${REPAIR_WARNING}`);
  });

  test('press keeps its settle notes and gains the disclosure once', async () => {
    const output = await render('press', {
      message: 'Tapped (10, 20)',
      x: 10,
      y: 20,
      warnings: [REPAIR_WARNING],
      settle: { settled: true, waitedMs: 400, diff: { summary: { additions: 1, removals: 0 } } },
    });
    expect(output.text).toBe(
      [
        'Tapped (10, 20)',
        'settled after 400ms: +1 -0 (~0 unchanged)',
        `Warning: ${REPAIR_WARNING}`,
      ].join('\n'),
    );
  });
});

// A device-chosen value with a C1 character and DEL, which JSON.stringify leaves raw.
const C1_VALUE = 'a\u009bb\u007fc';

test.each([
  {
    name: 'get attrs',
    command: 'get',
    input: { format: 'attrs' },
    result: { node: { label: C1_VALUE } },
  },
  { name: 'find node', command: 'find', input: {}, result: { node: { label: C1_VALUE } } },
  { name: 'metro', command: 'metro', input: { action: 'status' }, result: { status: C1_VALUE } },
  {
    name: 'session list',
    command: 'session',
    input: { action: 'list' },
    result: {
      sessions: [
        { name: C1_VALUE, createdAt: 1, device: { platform: 'ios', id: 'd1', name: 'iPhone' } },
      ],
    },
  },
] as const)(
  '$name prints JSON that stays valid after the CLI text escape',
  async ({ command, input, result }) => {
    const output = await render(command, result, input);

    const written = escapeTerminalText(output.text ?? '');
    expect(JSON.stringify(JSON.parse(written))).toContain(JSON.stringify(C1_VALUE));
  },
);

test('snapshot --raw prints JSON lines that stay valid after the CLI text escape', async () => {
  const output = await render(
    'snapshot',
    {
      nodes: [{ index: 0, ref: 'e1', type: 'button', label: C1_VALUE, depth: 0 }],
      truncated: false,
    },
    { raw: true },
  );

  const written = escapeTerminalText(output.text ?? '');
  const line = written.split('\n').find((candidate) => candidate.startsWith('{'));
  expect(line).toBeDefined();
  expect((JSON.parse(line!) as { label?: string }).label).toBe(C1_VALUE);
});

test('doctor keeps its colored status markers and escapes the check text', async () => {
  vi.stubEnv('FORCE_COLOR', '1');
  try {
    const output = await render('doctor', {
      status: 'pass',
      checks: [{ id: 'device', status: 'pass', summary: 'ok \u001b[8mhidden' }],
    });

    expect(output.terminalSafe).toBe(true);
    expect(output.text).toMatch(new RegExp(`${String.fromCharCode(27)}\\[\\d+m✓`));
    expect(output.text).toContain(String.raw`device: ok \u001b[8mhidden`);
    expect(output.text).not.toContain('ok \u001b[8m');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('debug folds a multi-line warning onto one Warning line', async () => {
  const output = await render('debug', {
    outPath: '/tmp/debug.crash',
    message: 'Crash read',
    crash: { topFrames: [], findings: [] },
    matchedImages: [],
    warnings: ['Symbols missing\nfor one image'],
  });

  const rendered = `${output.text ?? ''}${output.stderr ?? ''}`;
  expect(rendered.split('Warning: Symbols missing for one image').length - 1).toBe(1);
  expect(rendered).not.toContain('Symbols missing\nfor');
});
