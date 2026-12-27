import fs from 'node:fs';

import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';

vi.mock('../cli/commands/web.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cli/commands/web.ts')>();
  return { ...actual, runWebCommand: vi.fn(async () => 0) };
});

// Pass-through spy: the flushed exit path is the #1596 contract under test.
vi.mock('../cli/process-exit.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cli/process-exit.ts')>();
  return { ...actual, exitAfterFlush: vi.fn(actual.exitAfterFlush) };
});

import { runCli } from '../cli.ts';
import { runWebCommand } from '../cli/commands/web.ts';
import { exitAfterFlush } from '../cli/process-exit.ts';

const MCP_ARGS_MESSAGE =
  'mcp accepts no flags or arguments other than --structured, --help, and --version.';
import { installIsolatedCliTestEnv } from './cli-test-env.ts';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { mkdtempForTestSync, beginStderrCapture, beginStdoutCapture } from '@agent-device/test-kit';

afterEach(() => {
  vi.clearAllMocks();
});

function installExitSpy(): { calls: number[]; restore: () => void } {
  const originalExit = process.exit;
  const calls: number[] = [];
  (process as any).exit = ((code?: number) => {
    calls.push(code ?? 0);
  }) as typeof process.exit;
  return { calls, restore: () => (process.exit = originalExit) };
}

class ProcessExitSentinel extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

// `parseCliInputOrExit`'s early-exit branches run before `runCli`'s own
// try/catch, so — unlike `installExitSpy` above — the mock here must behave
// like a real `process.exit()` and actually stop execution (by throwing),
// or the function falls through past its `return exitAfterFlush(...)` into
// code that assumes a command was parsed.
function installTerminatingExitSpy(): { restore: () => void } {
  const originalExit = process.exit;
  (process as any).exit = ((code?: number) => {
    throw new ProcessExitSentinel(code ?? 0);
  }) as typeof process.exit;
  return { restore: () => (process.exit = originalExit) };
}

async function runCliExpectingExit(
  argv: string[],
  deps: { sendToDaemon: (...args: any[]) => Promise<DaemonResponse> },
): Promise<number> {
  try {
    await runCli(argv, deps as any);
  } catch (error) {
    if (error instanceof ProcessExitSentinel) return error.code;
    throw error;
  }
  throw new Error('expected runCli to exit');
}

test('--version exits 0 and prints the version, without touching the daemon', async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installTerminatingExitSpy();
  const stdout = beginStdoutCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => {
    throw new Error('sendToDaemon should not be called for --version');
  };

  let exitCode: number;
  try {
    exitCode = await runCliExpectingExit(['--version'], { sendToDaemon });
  } finally {
    stdout.restore();
    exitSpy.restore();
    restoreEnv();
  }

  assert.equal(exitCode, 0);
  assert.ok(stdout.read().trim().length > 0);
});

test('bare `help` with no target exits 0 and prints usage', async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installTerminatingExitSpy();
  const stdout = beginStdoutCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => {
    throw new Error('sendToDaemon should not be called for help');
  };

  let exitCode: number;
  try {
    exitCode = await runCliExpectingExit(['help'], { sendToDaemon });
  } finally {
    stdout.restore();
    exitSpy.restore();
    restoreEnv();
  }

  assert.equal(exitCode, 0);
  assert.ok(stdout.read().includes('agent-device'));
});

test('no command exits 1 and prints usage', async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installTerminatingExitSpy();
  const stdout = beginStdoutCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => {
    throw new Error('sendToDaemon should not be called with no command');
  };

  let exitCode: number;
  try {
    exitCode = await runCliExpectingExit([], { sendToDaemon });
  } finally {
    stdout.restore();
    exitSpy.restore();
    restoreEnv();
  }

  assert.equal(exitCode, 1);
  assert.ok(stdout.read().length > 0);
});

test("web command exits with runWebCommand's status code", async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installExitSpy();
  const sendToDaemon = async (): Promise<DaemonResponse> => {
    throw new Error('sendToDaemon should not be called for web');
  };
  vi.mocked(runWebCommand).mockResolvedValueOnce(0);

  try {
    await runCli(['web', 'status'], { sendToDaemon });
  } finally {
    exitSpy.restore();
    restoreEnv();
  }

  assert.deepEqual(exitSpy.calls, [0]);
  assert.equal(vi.mocked(runWebCommand).mock.calls.length, 1);
  assert.deepEqual(vi.mocked(runWebCommand).mock.calls[0]?.[0], ['status']);
});

// #1596: printDaemonLogTailOnError's --debug dump must stay bounded even when
// the daemon log itself is large — otherwise the dump risks the same
// process.exit()-truncates-a-pipe-write failure exitAfterFlush exists to fix.
test('a --debug failure caps the daemon-log-tail dump instead of printing it unbounded', async () => {
  const tempRoot = mkdtempForTestSync('agent-device-cli-log-tail-');
  const stateDir = path.join(tempRoot, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { logPath } = resolveDaemonPaths(stateDir);

  // 200 lines * 500 bytes = 100,000 bytes: within the existing 200-line cap,
  // but past the 64,000-byte cap this change adds — so only the byte cap can
  // explain the head line being absent from the captured output below.
  const headMarker = 'HEAD_OF_SEEDED_LOG_LINE_0000';
  const tailMarker = 'TAIL_OF_SEEDED_LOG_LINE_0199';
  const lines: string[] = [];
  for (let i = 0; i < 200; i += 1) {
    const marker = i === 0 ? headMarker : i === 199 ? tailMarker : `line-${i}`;
    lines.push(`${marker}-${'x'.repeat(500 - marker.length - 1)}`);
  }
  fs.writeFileSync(logPath, `${lines.join('\n')}\n`);

  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installExitSpy();
  const stderr = beginStderrCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => ({
    ok: false,
    error: { code: 'SESSION_NOT_FOUND', message: 'No active session' },
  });

  try {
    await runCli(['session', 'list', '--state-dir', stateDir, '--debug'], { sendToDaemon });
  } finally {
    stderr.restore();
    exitSpy.restore();
    restoreEnv();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  assert.deepEqual(exitSpy.calls, [1]);
  const output = stderr.read();
  assert.ok(output.includes('[daemon log]'), 'expected the daemon-log-tail block to be printed');
  assert.ok(output.includes(tailMarker), 'expected the most recent line to survive the byte cap');
  assert.ok(
    !output.includes(headMarker),
    'expected the byte cap to drop the oldest lines, not just the 200-line cap',
  );
});

// The end-to-end half of `is`'s documented contract: "is evaluates UI predicates against a
// selector expression and exits non-zero on failure" (website/docs/docs/commands.md).
//
// This deliberately does NOT know how the daemon decided. It was written when the direct-iOS
// shortcut answered some predicates itself and returned `{ok: true, pass: false}`, which the CLI
// rendered as `Passed: is text` with exit 0 (#1739). The shortcut is retired and every predicate
// now answers from the bound capture, so the guarantee is structural rather than guard-based —
// and this case survives that change untouched, because a failed assertion must exit non-zero
// whatever produced the failure.
test('a failed `is` predicate exits non-zero, whatever answered it', async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installExitSpy();
  const stderr = beginStderrCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => ({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      message: 'is text failed for selector id=greeting: expected="Welcome" actual="Goodbye"',
      details: { command: 'is', reason: 'predicate_failed', predicate: 'text' },
    },
  });

  try {
    await runCli(['is', 'text', 'id=greeting', 'Welcome'], { sendToDaemon });
  } finally {
    stderr.restore();
    exitSpy.restore();
    restoreEnv();
  }

  assert.deepEqual(exitSpy.calls, [1]);
  const output = stderr.read();
  assert.ok(output.includes('COMMAND_FAILED'), 'expected the typed failure on stderr');
  assert.ok(!output.includes('Passed'), 'a failed assertion must never render as passed');
});

test.each([undefined, 'digest', 'full'])(
  '#1596: failed suite exits 1 (level=%s)',
  async (level) => {
    const dir = mkdtempForTestSync('agent-device-failing-suite-');
    const flow = path.join(dir, 'login.ad');
    const report = path.join(dir, 'report.xml');
    fs.writeFileSync(flow, 'open "Demo"\n');
    const args = ['test', flow, '--json'];
    if (level) args.push('--level', level, '--report-junit', report);
    const failure = {
      file: flow,
      session: 'login',
      status: 'failed',
      attempts: 1,
      durationMs: 5,
      error: { message: 'Login failed' },
    };
    const restoreEnv = installIsolatedCliTestEnv();
    const exitSpy = installExitSpy();
    const stdout = beginStdoutCapture();
    const sendToDaemon = async (): Promise<DaemonResponse> => ({
      ok: true,
      data: {
        total: 1,
        executed: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        notRun: 0,
        durationMs: 5,
        failures: [failure],
        tests: [failure],
      },
    });

    try {
      await runCli(args, { sendToDaemon });
    } finally {
      stdout.restore();
      exitSpy.restore();
      restoreEnv();
    }

    assert.deepEqual(vi.mocked(exitAfterFlush).mock.calls, [[1]]);
    assert.deepEqual(exitSpy.calls, [1]);
    const envelope = JSON.parse(stdout.read());
    assert.equal(envelope.success, true);
    assert.equal(envelope.data.failed, 1);
    if (level) assert.match(fs.readFileSync(report, 'utf8'), /<failure message="Login failed"/);
  },
);

test.each([
  { argv: ['mcp', '--json'], stream: 'stdout', message: MCP_ARGS_MESSAGE },
  { argv: ['mcp', '--debug'], stream: 'stderr', message: MCP_ARGS_MESSAGE },
  { argv: ['mcp', '--structured', '--debug'], stream: 'stderr', message: MCP_ARGS_MESSAGE },
  {
    argv: ['mcp', 'extra'],
    stream: 'stderr',
    message: 'mcp accepts at most 0 positional argument(s), received 1',
  },
] as const)(
  '$argv fails with INVALID_ARGS instead of starting a server that ignores it',
  async ({ argv, stream, message }) => {
    const restoreEnv = installIsolatedCliTestEnv();
    const exitSpy = installTerminatingExitSpy();
    const stdout = beginStdoutCapture();
    const stderr = beginStderrCapture();
    const sendToDaemon = async (): Promise<DaemonResponse> => {
      throw new Error('sendToDaemon should not be called for mcp');
    };

    let exitCode: number;
    try {
      exitCode = await runCliExpectingExit([...argv], { sendToDaemon });
    } finally {
      stdout.restore();
      stderr.restore();
      exitSpy.restore();
      restoreEnv();
    }

    assert.equal(exitCode, 1);
    if (stream === 'stdout') {
      const error = JSON.parse(stdout.read()).error;
      assert.equal(error.code, 'INVALID_ARGS');
      assert.equal(error.message, message);
    } else {
      const output = stderr.read();
      assert.ok(output.includes('INVALID_ARGS'), output);
      assert.ok(output.includes(message), output);
    }
  },
);

// The cli_parse_failed diagnostic lands verbatim in the --debug transcript. A
// rejected command slot may hold a credential, so the diagnostic omits the
// command instead of republishing the raw argv[0].
test('a --debug parse failure does not publish the rejected command value', async () => {
  const restoreEnv = installIsolatedCliTestEnv();
  const exitSpy = installTerminatingExitSpy();
  const stdout = beginStdoutCapture();
  const stderr = beginStderrCapture();
  const sendToDaemon = async (): Promise<DaemonResponse> => {
    throw new Error('sendToDaemon should not be called for a parse failure');
  };

  let exitCode: number;
  try {
    exitCode = await runCliExpectingExit(['Sup3rSecretPass!2026', '--debug'], { sendToDaemon });
  } finally {
    stdout.restore();
    stderr.restore();
    exitSpy.restore();
    restoreEnv();
  }

  assert.equal(exitCode, 1);
  const diagnostic = stderr
    .read()
    .split('\n')
    .find((line) => line.includes('cli_parse_failed'));
  assert.ok(diagnostic, `expected a cli_parse_failed diagnostic, got:\n${stderr.read()}`);
  assert.equal(diagnostic.includes('Sup3rSecretPass!2026'), false);
  const event = JSON.parse(diagnostic.slice(diagnostic.indexOf('{'))) as Record<string, unknown>;
  assert.equal('command' in event, false);
});
