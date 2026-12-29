import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import * as aliases from '@agent-device/command-registry/cli-command-aliases';
import { parseArgs, parseRawArgs, readDiagnosticFlags } from '../args.ts';
import { AppError } from '@agent-device/kernel/errors';
import { listCliCommandNames } from '@agent-device/command-registry/catalog';
import { getCliCommandSchema } from '@agent-device/command-surface';

test('parseArgs rejects test retries above the supported ceiling', () => {
  assert.throws(
    () => parseArgs(['test', './suite', '--retries', '4'], { strictFlags: true }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      /Invalid retries: 4\. Expected number from 0 to 3/.test(error.message),
  );
});

test('only shared flag names need a command lookahead', () => {
  const normalize = vi.spyOn(aliases, 'normalizeCliCommandAlias');
  try {
    const replay = parseRawArgs(['-e', 'A=b', '-e', 'C=d', 'replay', 'x.ad']);
    assert.deepEqual(replay.flags.replayEnv, ['A=b', 'C=d']);
    assert.deepEqual(normalize.mock.calls, [['replay']]);

    normalize.mockClear();
    assert.deepEqual(parseRawArgs(['--env=A', 'build']).flags.buildEnv, ['A']);
    assert.deepEqual(normalize.mock.calls, [['build'], ['build']]);
  } finally {
    normalize.mockRestore();
  }
});

test('shared flags use the registry fallback without a known command', () => {
  assert.deepEqual(parseRawArgs(['--env=A']).flags.replayEnv, ['A']);
  assert.deepEqual(readDiagnosticFlags(['--env=A', 'build', '--json']), {
    command: 'build',
    providedFlags: [
      { key: 'replayEnv', token: '--env' },
      { key: 'json', token: '--json' },
    ],
  });
});

test('an option before the command resolves to the one of that command', () => {
  assert.deepEqual(parseArgs(['--env', 'NAME', 'build']).flags.buildEnv, ['NAME']);
  assert.deepEqual(parseArgs(['--json', '--env=NAME', 'build']).flags.buildEnv, ['NAME']);
  assert.deepEqual(parseArgs(['--env', 'A=b', 'replay', 'x.ad']).flags.replayEnv, ['A=b']);
});

test('parseArgs rejects --launch-args on commands that do not allow it', () => {
  assert.throws(
    () => parseArgs(['tap', '100', '200', '--launch-args', 'foo'], { strictFlags: true }),
    (error) => error instanceof AppError && error.code === 'INVALID_ARGS',
  );
});

test('parseArgs rejects invalid record --fps range', () => {
  assert.throws(
    () => parseArgs(['record', 'start', './capture.mp4', '--fps', '0'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message ===
        'Invalid fps: 0. Expected number from 1 to 120 (rounded down to an integer).',
  );
});

test('parseArgs names the accepted values of a refused flag value', () => {
  const cases: Array<[string[], Record<string, unknown>, string]> = [
    [
      ['open', 'com.example.app', '--wait', '240000'],
      { flag: '--wait', min: 100, max: 120000 },
      'Expected number from 100 to 120000 (rounded down to an integer).',
    ],
    [
      ['open', 'com.example.app', '--wait=soon'],
      { flag: '--wait', min: 100, max: 120000 },
      'Expected number from 100 to 120000 (rounded down to an integer).',
    ],
    [
      ['open', 'com.example.app', '--timeout', '0.5'],
      { flag: '--timeout', min: 1, max: undefined },
      'Expected number >= 1 (rounded down to an integer).',
    ],
    [
      ['screenshot', './shot.png', '--scale', '2'],
      { flag: '--scale', min: 0.01, max: 1 },
      'Expected number from 0.01 to 1.',
    ],
    [
      ['snapshot', '--target', 'watch'],
      { flag: '--target', allowed: ['mobile', 'tv', 'desktop'] },
      'Expected one of: mobile, tv, desktop.',
    ],
  ];

  for (const [argv, bounds, expected] of cases) {
    assert.throws(
      () => parseArgs(argv, { strictFlags: true }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, 'INVALID_ARGS');
        assert.deepEqual(error.details, { reason: 'flag_value_invalid', ...bounds });
        assert.ok(error.message.endsWith(expected), error.message);
        return true;
      },
      `expected ${argv.join(' ')} to be refused with its accepted values`,
    );
  }
});

test('parseArgs floors an in-range fractional value of an integer flag', () => {
  const parsed = parseArgs(['open', 'com.example.app', '--timeout', '1.5'], { strictFlags: true });
  assert.equal(parsed.flags.timeoutMs, 1);
});

test('parseArgs refuses the --metro-kind alias on metro prepare and keeps it on connect', () => {
  // `metro prepare` reads --kind only. --metro-kind stays a connect hint: it names the
  // launcher kind deferred Metro preparation runs with, so connect still parses it.
  assert.throws(
    () =>
      parseArgs(
        [
          'metro',
          'prepare',
          '--public-base-url',
          'https://sandbox.example.test',
          '--metro-kind',
          'expo',
        ],
        { strictFlags: true },
      ),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Flag --metro-kind is not supported for command metro.',
  );

  const prepare = parseArgs(
    ['metro', 'prepare', '--public-base-url', 'https://sandbox.example.test', '--kind', 'expo'],
    { strictFlags: true },
  );
  assert.equal(prepare.command, 'metro');
  assert.deepEqual(prepare.positionals, ['prepare']);
  assert.equal(prepare.flags.kind, 'expo');

  const connect = parseArgs(['connect', 'proxy', '--metro-kind', 'expo'], { strictFlags: true });
  assert.equal(connect.command, 'connect');
  assert.equal(connect.flags.metroKind, 'expo');
});

test('parseArgs refuses a record option the chosen action never reads', () => {
  const cases: Array<[string[], string]> = [
    [
      ['record', 'start', './capture.mp4', '--out', './elsewhere.mp4'],
      'record start does not read --out',
    ],
    [['record', 'stop', '--fps', '30'], 'record stop does not read --fps'],
    [
      ['record', 'contact-sheet', './clip.mp4', '--fps', '30'],
      'record contact-sheet does not read --fps',
    ],
  ];

  for (const [argv, message] of cases) {
    assert.throws(
      () => parseArgs(argv, { strictFlags: true }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        error.message.startsWith(message),
      `expected ${argv.join(' ')} to be refused`,
    );
  }
});

test('parseArgs accepts the options each record action reads', () => {
  const cases: string[][] = [
    ['record', 'start', './capture.mp4', '--fps', '30', '--quality', 'high', '--hide-touches'],
    ['record', 'stop'],
    ['record', 'stop', '--hide-touches'],
    ['record', 'contact-sheet', './clip.mp4', '--out', './sheet.png'],
  ];

  for (const argv of cases) {
    assert.doesNotThrow(() => parseArgs(argv, { strictFlags: true }), `expected ${argv.join(' ')}`);
  }
});

test('parseArgs refuses an option the selected action of a command never reads', () => {
  const cases: Array<[string[], string]> = [
    [['diff', 'snapshot', '--baseline', './base.png'], 'diff snapshot does not read --baseline'],
    [
      ['diff', 'screenshot', '--baseline', './base.png', '--depth', '3'],
      'diff screenshot does not read --depth',
    ],
    [
      ['perf', 'cpu', 'profile', 'stop', '--kind', 'xctrace', '--template', 'Time Profiler'],
      'perf cpu profile stop does not read --template',
    ],
    [['perf', 'frames', '--template', 'Time Profiler'], 'perf frames does not read --template'],
    [['metro', 'reload', '--project-root', './app'], 'metro reload does not read --project-root'],
    [['logs', 'path', '--restart'], 'logs path does not read --restart'],
    [['session', 'list', '--force'], 'session list does not read --force'],
  ];

  for (const [argv, message] of cases) {
    assert.throws(
      () => parseArgs(argv, { strictFlags: true }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        error.message.startsWith(message),
      `expected ${argv.join(' ')} to be refused`,
    );
  }
});

test('parseArgs accepts the options the selected action of a command reads', () => {
  const cases: string[][] = [
    ['diff', 'snapshot', '-i', '--depth', '3', '--raw'],
    ['diff', 'screenshot', '--baseline', './base.png', '--out', './diff.png', '--threshold', '0.2'],
    'perf cpu profile start --kind xctrace --template Profiler --out ./app.trace'.split(' '),
    ['perf', 'cpu', 'profile', 'stop', '--kind', 'xctrace', '--out', './app.trace'],
    ['metro', 'reload', '--metro-port', '8082', '--probe-timeout-ms', '5000'],
    ['logs', 'clear', '--restart'],
    ['session', 'save-script', './flow.ad', '--force'],
  ];

  for (const argv of cases) {
    assert.doesNotThrow(() => parseArgs(argv, { strictFlags: true }), `expected ${argv.join(' ')}`);
  }
});

test('parseArgs leaves an option every action reads to the command itself', () => {
  // --json and --no-record are read whatever action follows the command name, so an action table that
  // does not list them must not turn them into unread options.
  for (const argv of [
    ['record', 'stop', '--json'],
    ['record', 'contact-sheet', './clip.mp4', '--no-record'],
  ]) {
    assert.doesNotThrow(() => parseArgs(argv, { strictFlags: true }), `expected ${argv.join(' ')}`);
  }
});

test('parseArgs leaves a command without an action table to its own validation', () => {
  // `network` declares no action option table at all, and `record nonsense` names an action the record
  // table never lists. Neither may be refused as an unread option here: the first is validated by its
  // own command, and an action the table does not list belongs to the reader that owns the action list.
  assert.doesNotThrow(() =>
    parseArgs(['network', 'dump', '--include', 'all'], { strictFlags: true }),
  );
  assert.doesNotThrow(() =>
    parseArgs(['record', 'nonsense', '--fps', '30'], { strictFlags: true }),
  );
});

test('parseArgs rejects invalid swipe pattern', () => {
  assert.throws(
    () => parseArgs(['swipe', '0', '0', '10', '10', '--pattern', 'diagonal']),
    /Invalid pattern/,
  );
});

test('parseArgs rejects conflicting back mode flags', () => {
  assert.throws(
    () => parseArgs(['back', '--in-app', '--system'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message ===
        'back accepts only one explicit mode flag: use either --in-app or --system.',
  );
});

test('debug rejects unrelated diagnostics flags', () => {
  assert.throws(
    () => parseArgs(['debug', 'symbols', '--include', 'headers']),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('not supported for command debug'),
  );
});

test('compat mode warns and strips unsupported command flags', () => {
  const parsed = parseArgs(['press', '10', '20', '--pause-ms', '2'], { strictFlags: false });
  assert.equal(parsed.command, 'press');
  assert.equal(parsed.flags.pauseMs, undefined);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0]!, /not supported for command press/);
});

test('strict mode rejects unsupported pilot-command flags', () => {
  assert.throws(
    () => parseArgs(['press', '10', '20', '--pause-ms', '2'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('not supported for command press'),
  );
});

test('strict mode rejects Metro override flags on doctor', () => {
  assert.throws(
    () => parseArgs(['doctor', '--metro-port', '9090'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('not supported for command doctor'),
  );
});

test('strict mode rejects removed secondary alias', () => {
  assert.throws(
    () => parseArgs(['click', '@e5', '--secondary'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Unknown flag.',
  );
});

test('strict mode rejects click-only button flag on press', () => {
  assert.throws(
    () => parseArgs(['press', '10', '20', '--button', 'secondary'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('not supported for command press'),
  );
});

test('unknown short flags are rejected', () => {
  assert.throws(
    () => parseArgs(['press', '10', '20', '-x'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Unknown flag.',
  );
});

test('negative numeric positionals are accepted without -- separator', () => {
  const typed = parseArgs(['type', '-123'], { strictFlags: true });
  assert.equal(typed.command, 'type');
  assert.deepEqual(typed.positionals, ['-123']);

  const typedMulti = parseArgs(['type', '-123', '-456'], { strictFlags: true });
  assert.equal(typedMulti.command, 'type');
  assert.deepEqual(typedMulti.positionals, ['-123', '-456']);

  const pressed = parseArgs(['press', '-10', '20'], { strictFlags: true });
  assert.equal(pressed.command, 'press');
  assert.deepEqual(pressed.positionals, ['-10', '20']);
});

test('get accepts a snapshot ref with a multiword label', () => {
  const parsed = parseArgs(['get', 'text', '@e5-s3', 'World', 'Clock'], { strictFlags: true });

  assert.equal(parsed.command, 'get');
  assert.deepEqual(parsed.positionals, ['text', '@e5-s3', 'World', 'Clock']);
});

test('bounded commands reject excess positionals from their CLI schema', () => {
  for (const command of listCliCommandNames()) {
    const schema = getCliCommandSchema(command);
    if (schema.allowsExtraPositionals) continue;
    const maximum = schema.positionalArgs?.length ?? 0;
    const positionals = Array.from({ length: maximum + 1 }, (_, index) => `arg-${index + 1}`);

    assert.throws(
      () => parseArgs([command, ...positionals], { strictFlags: true }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        error.message ===
          `${command} accepts at most ${maximum} positional argument(s), received ${positionals.length}`,
      `Expected ${command} to reject excess positionals`,
    );
  }
});

test('command-specific flags without command fail in strict mode', () => {
  assert.throws(
    () => parseArgs(['--depth', '3'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('requires a command that supports it'),
  );
});

test('command-specific flags without command warn and strip in compat mode', () => {
  const parsed = parseArgs(['--depth', '3'], { strictFlags: false });
  assert.equal(parsed.command, null);
  assert.equal(parsed.flags.snapshotDepth, undefined);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0]!, /requires a command that supports/);
});

test('all commands participate in strict command-flag validation', () => {
  assert.throws(
    () => parseArgs(['open', 'Settings', '--depth', '1'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('not supported for command open'),
  );
});

test('invalid range errors are deterministic', () => {
  assert.throws(
    () => parseArgs(['snapshot', '--backend', 'xctest'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Unknown flag.',
  );
  assert.throws(
    () => parseArgs(['snapshot', '--depth', '-1'], { strictFlags: true }),
    (error) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Invalid depth: -1. Expected number >= 0 (rounded down to an integer).',
  );
});

test('parseArgs rejects an empty numeric flag value instead of reading it as 0', () => {
  for (const argv of [
    ['test', './suite', '--retries='],
    ['test', './suite', '--retries', ''],
    ['test', './suite', '--retries', ' '],
  ]) {
    assert.throws(
      () => parseArgs(argv, { strictFlags: true }),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'INVALID_ARGS' &&
        error.message === 'Flag --retries requires a value.',
      `expected ${JSON.stringify(argv)} to be refused`,
    );
  }
});

// A rejected argv value can be a credential the caller typed into the wrong
// slot. Producers print the count, the flag name, or the accepted values; they
// never echo the rejected value, whatever shape it has.
test('INVALID_ARGS messages never echo a rejected argv value', () => {
  const rejectedValues = [
    'Sup3rSecretPass!2026',
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'aB3dEfGh1jKlMn/oPqRsTuVw',
    'adc_cli_samplecredential2026',
  ];
  const capture = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      if (error instanceof AppError) return error.message;
      throw error;
    }
    throw new Error('Expected the parse to refuse');
  };

  for (const value of rejectedValues) {
    for (const message of [
      capture(() => parseArgs([value], { strictFlags: true })),
      capture(() => parseArgs(['fill', '--platform', value], { strictFlags: true })),
      capture(() => parseArgs(['record', 'start', 'x', '--fps', value], { strictFlags: true })),
      capture(() => parseArgs(['mcp', value], { strictFlags: true })),
      // A dash-prefixed credential lands on the unknown-flag path instead, in
      // both its short and long spellings; the formatter must not echo it there
      // either, whatever the caller does with `--debug`/`--json` output.
      capture(() => parseArgs(['fill', '@e1', `-${value}`], { strictFlags: true })),
      capture(() => parseArgs(['fill', '--debug', `--${value}`], { strictFlags: true })),
    ]) {
      assert.equal(message.includes(value), false, `${value} leaked through: ${message}`);
    }
  }
});

const UDID = '1B517349-AB15-4B98-B0B9-7E328FB06475';

test('one argv token of known flags splits into separate flags', () => {
  const parsed = parseArgs(['snapshot', '-i', `--platform ios --udid ${UDID}`], {
    strictFlags: true,
  });
  assert.equal(parsed.command, 'snapshot');
  assert.deepEqual(parsed.positionals, []);
  assert.equal(parsed.flags.platform, 'ios');
  assert.equal(parsed.flags.udid, UDID);
  assert.equal(parsed.flags.snapshotInteractiveOnly, true);
});

test('a joined flag token keeps positionals after it in place', () => {
  const parsed = parseArgs(['open', `--platform ios --udid ${UDID}`, 'com.example.app'], {
    strictFlags: true,
  });
  assert.equal(parsed.command, 'open');
  assert.deepEqual(parsed.positionals, ['com.example.app']);
  assert.equal(parsed.flags.udid, UDID);
});

test('a joined token with an unknown piece names the whitespace cause', () => {
  assertWhitespaceError(['snapshot', `--platform ios --nope ${UDID}`]);
});

test('a joined token with a bare word that no flag consumes is not split', () => {
  assertWhitespaceError(['snapshot', '--platform ios extra']);
});

test('a joined token with an inline-value piece splits', () => {
  const parsed = parseArgs(['snapshot', `--udid ${UDID} --platform=ios`], { strictFlags: true });
  assert.equal(parsed.flags.platform, 'ios');
  assert.equal(parsed.flags.udid, UDID);
});

test('a joined token whose first piece has an unknown inline flag names the whitespace cause', () => {
  assertWhitespaceError(['snapshot', '--nope=1 --platform ios']);
});

test('a joined token with an invalid value for a known flag reports that value error', () => {
  assert.throws(
    () => parseArgs(['snapshot', `--udid ${UDID} --platform symbian`], { strictFlags: true }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.startsWith('Invalid platform.') &&
      !error.message.includes('contains spaces'),
  );
});

test('a spaced flag value and a spaced positional parse as before', () => {
  const opened = parseArgs(['open', 'Expo Go', '--device', 'iPhone 17 Pro'], { strictFlags: true });
  assert.deepEqual(opened.positionals, ['Expo Go']);
  assert.equal(opened.flags.device, 'iPhone 17 Pro');
  const filled = parseArgs(['fill', '@e1', 'two words'], { strictFlags: true });
  assert.deepEqual(filled.positionals, ['@e1', 'two words']);
});

function assertWhitespaceError(argv: string[]): void {
  assert.throws(
    () => parseArgs(argv, { strictFlags: true }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.startsWith('Unknown flag.') &&
      error.message.includes('contains spaces') &&
      error.message.includes('zsh does not split'),
  );
}
