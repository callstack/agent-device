import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { mkdtempForTestSync, withCapturedStderrAsync } from '@agent-device/test-kit';
import { registerRecoveryLink } from '@agent-device/command-output';
import { printHumanError } from './failure-output.ts';

test('printHumanError writes a body-less failure as its one summary line', async () => {
  const stderr = await withCapturedStderrAsync(async () => {
    await printHumanError(
      new AppError('COMMAND_FAILED', 'Could not reach the app', { hint: 'Open the app first.' }),
    );
  });

  assert.equal(
    stderr,
    'Error (COMMAND_FAILED): Could not reach the app. Next: Open the app first.\n',
  );
});

// Callers merge stderr into stdout and keep `tail -1` or `head -1`; both must be the summary.
test('printHumanError closes a multi-line failure with the same summary line', async () => {
  const stderr = await withCapturedStderrAsync(async () => {
    await printHumanError(
      new AppError('COMMAND_FAILED', 'boom', { logPath: '/tmp/req.ndjson', dispatched: 'unknown' }),
    );
  });

  const lines = stderr.trimEnd().split('\n');
  assert.deepEqual(lines, [
    'Error (COMMAND_FAILED): boom. May have reached the device. Next: Run snapshot to check the screen before you retry. Read the diagnostics log for the failing step.',
    'Log: /tmp/req.ndjson',
    'Error (COMMAND_FAILED): boom. May have reached the device. Next: Run snapshot to check the screen before you retry. Read the diagnostics log for the failing step.',
  ]);
});

const TOP_UP_URL = registerRecoveryLink('https://cloud.example/app/billing#top-up');
const BALANCE_REFUSAL = new AppError('ACCOUNT_ACTION_REQUIRED', 'The cloud balance is too low.', {
  reason: 'insufficient_balance',
  hint: `Top up the balance (needs $0.50 more).\nTop up at ${TOP_UP_URL}`,
  shortfallUsdMicros: '500000',
  topUpUrl: TOP_UP_URL,
  logPath: '/tmp/req.ndjson',
});

// NO_COLOR keeps the block plain even when FORCE_COLOR asks for color.
test('printHumanError prints a terminal failure once, after a blank line, with the log last', async () => {
  vi.stubEnv('NO_COLOR', '1');
  vi.stubEnv('FORCE_COLOR', '1');
  try {
    const stderr = await withCapturedStderrAsync(
      async () => {
        await printHumanError(BALANCE_REFUSAL, { command: 'connect' });
      },
      { interactive: true },
    );

    assert.equal(
      stderr,
      [
        '',
        'Error: The cloud balance is too low.',
        'Code: ACCOUNT_ACTION_REQUIRED (insufficient_balance)',
        'Next: Top up $0.50, then run the command again:',
        `  ${TOP_UP_URL}`,
        'Log: /tmp/req.ndjson',
        '',
      ].join('\n'),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test('printHumanError puts an account step after the cleanup guidance in a terminal', async () => {
  vi.stubEnv('NO_COLOR', '1');
  try {
    const stderr = await withCapturedStderrAsync(
      async () => {
        await printHumanError(
          new AppError('ACCOUNT_ACTION_REQUIRED', 'This API key reached its spending limit.', {
            reason: 'key_budget_exceeded',
            cleanup: 'unconfirmed',
            hint: 'Run agent-device disconnect --session <name> to end what this connect left.',
          }),
        );
      },
      { interactive: true },
    );

    assert.match(
      stderr,
      /\nNext: Run agent-device disconnect --session <name> to end what this connect left\.\n {2}Raise the limit in the dashboard or wait for the next month\.\n/,
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test('printHumanError keeps the machine hint on a non-terminal stream', async () => {
  const stderr = await withCapturedStderrAsync(async () => {
    await printHumanError(BALANCE_REFUSAL, { command: 'connect' });
  });

  assert.equal(
    stderr.split('\n')[0],
    `Error (ACCOUNT_ACTION_REQUIRED): The cloud balance is too low. Next: Top up the balance (needs $0.50 more). Top up at ${TOP_UP_URL}`,
  );
});

test.each(['.', '..'])(
  'printHumanError preserves the command failure for invalid remote session %s',
  async (session) => {
    const stateDir = mkdtempForTestSync('failure-output-invalid-record-');
    const outside = path.join(
      stateDir,
      ...(session === '.' ? ['remote-diagnostics'] : []),
      'requests',
      'abc123.ndjson',
    );
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'private outside record');
    const stderr = await withCapturedStderrAsync(async () => {
      await printHumanError(new AppError('COMMAND_FAILED', 'Original command failed'), {
        debugTier: true,
        logTail: {
          daemonBaseUrl: 'https://remote.example.test',
          daemonPaths: { baseDir: stateDir, logPath: path.join(stateDir, 'daemon.log') },
          record: { session, requestId: 'abc123' },
        },
      });
    });
    assert.ok(stderr.startsWith('Error (COMMAND_FAILED): Original command failed'));
    assert.equal(stderr.includes('private outside record'), false);
    assert.equal(stderr.includes('[remote diagnostics]'), false);
  },
);

test.each(['local', 'remote'] as const)(
  'printHumanError includes available %s diagnostics',
  async (source) => {
    const stateDir = mkdtempForTestSync('failure-output-valid-record-');
    const logPath = path.join(stateDir, 'daemon.log');
    const recordPath =
      source === 'local'
        ? logPath
        : path.join(stateDir, 'remote-diagnostics', 'valid-session', 'requests', 'abc123.ndjson');
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    fs.writeFileSync(recordPath, 'original failure evidence\n');
    const stderr = await withCapturedStderrAsync(async () => {
      await printHumanError(new AppError('COMMAND_FAILED', 'Original command failed'), {
        debugTier: true,
        logTail: {
          daemonBaseUrl: source === 'remote' ? 'https://remote.example.test' : undefined,
          daemonPaths: { baseDir: stateDir, logPath },
          record: { session: 'valid-session', requestId: 'abc123' },
        },
      });
    });
    assert.ok(stderr.startsWith('Error (COMMAND_FAILED): Original command failed'));
    assert.ok(stderr.includes(`[${source === 'local' ? 'daemon log' : 'remote diagnostics'}]`));
    assert.ok(stderr.includes('original failure evidence'));
  },
);

test('printHumanError writes a warning once, escaped, and a details block that still parses', async () => {
  const warning = 'The remote script could not be saved to /tmp/a\u001b[8mb\u009bc.ad.';
  const stderr = await withCapturedStderrAsync(async () => {
    await printHumanError(new AppError('COMMAND_FAILED', 'boom', { warnings: [warning] }), {
      debugTier: true,
    });
  });

  assert.equal(
    stderr.split(
      String.raw`Warning: The remote script could not be saved to /tmp/a\u001b[8mb\u009bc.ad.`,
    ).length - 1,
    1,
    stderr,
  );
  assert.deepEqual(
    [...stderr].filter(
      (char) =>
        (char < ' ' && char !== '\n' && char !== '\t') || (char >= '\u007f' && char <= '\u009f'),
    ),
    [],
  );
  const details = stderr.slice(stderr.indexOf('{'), stderr.lastIndexOf('}') + 1);
  assert.deepEqual((JSON.parse(details) as { warnings: string[] }).warnings, [warning]);
});
