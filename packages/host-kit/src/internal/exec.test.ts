import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  coerceExecResult,
  commandDeveloperDir,
  executablePaths,
  commandHostEnvironment,
  isCommandTimeoutError,
  requireExecSuccess,
  runCmd,
  runCmdBackground,
  runCmdDetached,
  runCmdStreaming,
  runCmdSync,
  unrefDetachedChannel,
  whichCmd,
  withCommandHost,
  type ExecResult,
} from './exec.ts';
import { AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

test('runCmd enforces timeoutMs and rejects with COMMAND_FAILED', async () => {
  await assert.rejects(
    runCmd(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { timeoutMs: 100 }),
    (error: unknown) => {
      const err = error as { code?: string; message?: string; details?: Record<string, unknown> };
      return (
        err?.code === 'COMMAND_FAILED' &&
        typeof err?.message === 'string' &&
        err.message.includes('timed out') &&
        err.details?.timeoutMs === 100
      );
    },
  );
});

test('runCmd aborts with request cancellation details', async () => {
  const controller = new AbortController();
  const promise = runCmd(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
    signal: controller.signal,
  });
  controller.abort();

  await assertRejectsRequestCanceled(promise);
});

test('runCmd abort keeps cancellation details while writing stdin', async () => {
  const controller = new AbortController();
  const promise = runCmd(
    process.execPath,
    ['-e', ['process.stdin.resume();', 'setTimeout(() => {}, 10_000);'].join('')],
    {
      signal: controller.signal,
      stdin: Buffer.alloc(512_000, 'a'),
    },
  );
  controller.abort();

  await assertRejectsRequestCanceled(promise);
});

test('runCmd writes stdin through pipeline', async () => {
  const stdin = Buffer.alloc(256_000, 'a');
  const result = await runCmd(
    process.execPath,
    [
      '-e',
      [
        'let bytes = 0;',
        'process.stdin.on("data", chunk => { bytes += chunk.length; });',
        'process.stdin.on("end", () => process.stdout.write(String(bytes)));',
      ].join(''),
    ],
    { stdin },
  );

  assert.equal(result.stdout, String(stdin.length));
});

test('runCmdBackground can leave output streams to the caller', async () => {
  const { child, wait } = runCmdBackground(
    process.execPath,
    ['-e', 'process.stdout.write("out"); process.stderr.write("err");'],
    { captureOutput: false },
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
  });

  const result = await wait;

  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(stdout, 'out');
  assert.equal(stderr, 'err');
});

test('runCmdBackground aborts with request cancellation details', async () => {
  const controller = new AbortController();
  const { wait } = runCmdBackground(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
    signal: controller.signal,
  });
  controller.abort();

  await assertRejectsRequestCanceled(wait);
});

test('whichCmd resolves absolute executable paths without invoking a shell', async () => {
  assert.equal(await whichCmd(process.execPath, process.env), true);
});

async function assertRejectsRequestCanceled(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    const err = error as { code?: string; message?: string; details?: Record<string, unknown> };
    return (
      err?.code === 'COMMAND_FAILED' &&
      err.message === 'request canceled' &&
      err.details?.reason === 'request_canceled'
    );
  });
}

test('whichCmd resolves bare commands from PATH', async () => {
  assert.equal(await whichCmd('node', process.env), true);
});

test.runIf(process.platform !== 'win32')(
  'process helpers reject relative executable paths',
  async () => {
    const root = mkdtempForTestSync('agent-device-runcmd-relative-');
    const target = path.join(root, 'local-node');
    fs.symlinkSync(process.execPath, target);

    try {
      await assert.rejects(
        runCmd('./local-node', ['-e', 'process.stdout.write("ok")'], {
          cwd: root,
        }),
        { code: 'INVALID_ARGS' },
      );
      await assert.rejects(
        runCmdStreaming('./local-node', ['-e', 'process.stdout.write("ok")'], {
          cwd: root,
        }),
        { code: 'INVALID_ARGS' },
      );
      assert.throws(
        () =>
          runCmdSync('./local-node', ['-e', 'process.stdout.write("ok")'], {
            cwd: root,
          }),
        { code: 'INVALID_ARGS' },
      );
      assert.throws(
        () =>
          runCmdDetached('./local-node', ['-e', 'process.stdout.write("ok")'], {
            cwd: root,
          }),
        { code: 'INVALID_ARGS' },
      );
      assert.throws(
        () =>
          runCmdBackground('./local-node', ['-e', 'process.stdout.write("ok")'], {
            cwd: root,
          }),
        { code: 'INVALID_ARGS' },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test.runIf(process.platform !== 'win32')(
  'runCmd accepts absolute executable paths without shell execution',
  async () => {
    const root = mkdtempForTestSync('agent-device-runcmd-absolute-');
    const target = path.join(root, 'local-node');
    fs.symlinkSync(process.execPath, target);

    try {
      const result = await runCmd(target, ['-e', 'process.stdout.write("ok")'], {
        cwd: root,
      });
      assert.equal(result.stdout, 'ok');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('whichCmd rejects suspicious command strings', async () => {
  assert.equal(await whichCmd('node; rm -rf /', process.env), false);
  assert.equal(await whichCmd('./node', process.env), false);
});

test.runIf(process.platform !== 'win32')(
  'executablePaths yields every executable match in PATH order as an absolute path',
  async () => {
    const root = mkdtempForTestSync('agent-device-executable-paths-');
    for (const name of ['folder/fake-tool', 'first', 'plain', 'second'])
      fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, 'first/fake-tool'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'plain/fake-tool'), '', { mode: 0o644 });
    fs.writeFileSync(path.join(root, 'second/fake-tool'), '', { mode: 0o755 });

    try {
      const PATH = [
        path.join(root, 'folder'),
        path.join(root, 'plain'),
        path.relative(process.cwd(), path.join(root, 'second')),
        path.join(root, 'first'),
      ].join(path.delimiter);
      const found: string[] = [];
      for await (const executable of executablePaths('fake-tool', { PATH })) found.push(executable);
      assert.deepEqual(found, [
        path.join(root, 'second/fake-tool'),
        path.join(root, 'first/fake-tool'),
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('whichCmd ignores directories that match a command name in PATH', async () => {
  const root = mkdtempForTestSync('agent-device-whichcmd-');
  const fakeCommandDir = path.join(root, 'fake-tool');
  fs.mkdirSync(fakeCommandDir);

  try {
    const env = { PATH: `${root}${path.delimiter}${process.env.PATH ?? ''}` };
    assert.equal(await whichCmd('fake-tool', env), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('requireExecSuccess passes a zero-exit result through untouched', () => {
  const result: ExecResult = { stdout: 'ok', stderr: '', exitCode: 0 };
  assert.equal(
    requireExecSuccess(result, 'should not throw', () => {
      throw new Error('extra must not be evaluated on success');
    }),
    result,
  );
});

test('requireExecSuccess throws a flagged COMMAND_FAILED with lazy extras on failure', () => {
  const result: ExecResult = { stdout: 'out', stderr: 'boom\n', exitCode: 3 };
  try {
    requireExecSuccess(result, 'tool failed', (failed) => ({ hint: `saw ${failed.exitCode}` }));
    assert.fail('expected requireExecSuccess to throw');
  } catch (error) {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(error.message, 'tool failed');
    assert.equal(error.details?.processExitError, true);
    assert.equal(error.details?.stderr, 'boom\n');
    assert.equal(error.details?.exitCode, 3);
    assert.equal(error.details?.hint, 'saw 3');
  }
});

test('coerceExecResult repairs loosely-typed provider results and keeps typed ones identical', () => {
  const typed: ExecResult = { stdout: 'a', stderr: 'b', exitCode: 0 };
  assert.equal(coerceExecResult(typed), typed);

  const loose = coerceExecResult({
    stdout: undefined,
    stderr: 42,
    exitCode: undefined,
  } as unknown as ExecResult);
  assert.deepEqual(loose, { stdout: '', stderr: '42', exitCode: 1 });
});

test('isCommandTimeoutError reads the structured timeout, not the message text', async () => {
  const killedAtTimeout = await runCmd(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
    timeoutMs: 50,
  }).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(isCommandTimeoutError(killedAtTimeout));

  assert.ok(
    isCommandTimeoutError(
      (() => {
        try {
          runCmdSync(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { timeoutMs: 50 });
          return null;
        } catch (error) {
          return error;
        }
      })(),
    ),
  );

  // A tool that failed on its own and said "timed out" in its output: same
  // code, same wording, no timeout we imposed.
  assert.equal(
    isCommandTimeoutError(
      new AppError('COMMAND_FAILED', 'xcodebuild timed out after 10ms', { cmd: 'xcodebuild' }),
    ),
    false,
  );
  assert.equal(isCommandTimeoutError(new Error('timed out after 10ms')), false);
  assert.equal(isCommandTimeoutError(undefined), false);
});

const PRINT_DEVELOPER_DIR = ['-e', 'process.stdout.write(process.env.DEVELOPER_DIR ?? "")'];

function hostWith(env: Record<string, string | undefined>): HostEnvironment {
  return { env: { ...process.env, ...env }, cwd: process.cwd() };
}

test('a request command env reaches spawned commands; outside it they inherit the host env', async () => {
  const host = hostWith({ DEVELOPER_DIR: '/daemon/Developer' });
  const inherited = await runCmd(process.execPath, PRINT_DEVELOPER_DIR, { env: host.env });
  assert.equal(inherited.stdout, '/daemon/Developer');

  const [first, second, unscoped, hostOnly] = await Promise.all([
    withCommandHost({ host, requestEnv: { DEVELOPER_DIR: '/a/Developer' } }, async () =>
      runCmd(process.execPath, PRINT_DEVELOPER_DIR, { env: host.env }),
    ),
    withCommandHost({ host, requestEnv: { DEVELOPER_DIR: '/b/Developer' } }, async () =>
      runCmdSync(process.execPath, PRINT_DEVELOPER_DIR),
    ),
    withCommandHost({ host, requestEnv: undefined }, async () =>
      runCmd(process.execPath, PRINT_DEVELOPER_DIR, { env: host.env }),
    ),
    withCommandHost({ host, requestEnv: undefined }, async () =>
      runCmd(process.execPath, PRINT_DEVELOPER_DIR),
    ),
  ]);
  assert.equal(first.stdout, '/a/Developer');
  assert.equal(second.stdout, '/b/Developer');
  assert.equal(unscoped.stdout, '/daemon/Developer');
  assert.equal(hostOnly.stdout, '/daemon/Developer');
});

const PRINT_TZ_AND_LOCALE = [
  '-e',
  'process.stdout.write(`${process.env.TZ ?? ""}|${process.env.LC_ALL ?? ""}`)',
];

test('envOverrides are the final word over the bound host environment, keeping TZ under a locale pin', async () => {
  // Overrides merge over the effective child env instead of replacing it, so an `LC_ALL=C` pin
  // alone still lets `TZ` through; the lstart probe itself pins `TZ=UTC` on top (host-process).
  const host = hostWith({ TZ: 'Pacific/Kiritimati' });
  const [pinned, requestEnvOverridden] = await Promise.all([
    withCommandHost({ host, requestEnv: undefined }, async () =>
      runCmd(process.execPath, PRINT_TZ_AND_LOCALE, { envOverrides: { LC_ALL: 'C' } }),
    ),
    withCommandHost({ host, requestEnv: { LC_ALL: 'fr_FR.UTF-8' } }, async () =>
      runCmd(process.execPath, PRINT_TZ_AND_LOCALE, { envOverrides: { LC_ALL: 'C' } }),
    ),
  ]);
  assert.equal(pinned.stdout, 'Pacific/Kiritimati|C');
  assert.equal(
    requestEnvOverridden.stdout,
    'Pacific/Kiritimati|C',
    'the override is the final word, ahead of the request env too',
  );
});

test.runIf(process.platform !== 'win32')(
  'xcrun tool-not-found failures name the developer dir and how to change it',
  async () => {
    const binDir = mkdtempForTestSync('agent-device-exec-xcrun-');
    const xcrun = path.join(binDir, 'xcrun');
    fs.writeFileSync(
      xcrun,
      '#!/bin/sh\necho \'xcrun: error: unable to find utility "simctl", not a developer tool or in PATH\' >&2\nexit 72\n',
      { mode: 0o755 },
    );
    await assert.rejects(
      withCommandHost(
        {
          host: hostWith({}),
          requestEnv: { DEVELOPER_DIR: '/Library/Developer/CommandLineTools' },
        },
        async () => runCmd(xcrun, ['simctl', 'list']),
      ),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'xcrun-tool-not-found');
        assert.equal(error.details?.developerDir, '/Library/Developer/CommandLineTools');
        assert.match(
          String(error.details?.hint),
          /simctl in DEVELOPER_DIR \/Library\/Developer\/CommandLineTools/,
        );
        assert.match(String(error.details?.hint), /xcode-select -s/);
        return true;
      },
    );
  },
);

const XCRUN_DEVICECTL_NOT_FOUND = {
  stdout: '',
  stderr: 'xcrun: error: unable to find utility "devicectl", not a developer tool or in PATH\n',
  exitCode: 72,
};

test('an allowFailure xcrun result guarded by requireExecSuccess gets the toolchain hint over the caller hint', async () => {
  await assert.rejects(
    withCommandHost(
      {
        host: hostWith({}),
        requestEnv: { DEVELOPER_DIR: '/Library/Developer/CommandLineTools' },
      },
      async () =>
        requireExecSuccess(XCRUN_DEVICECTL_NOT_FOUND, 'Failed to install app', {
          cmd: 'xcrun',
          args: ['devicectl', 'device', 'install', 'app'],
          hint: 'Ensure the iOS device is unlocked, trusted, and available in Xcode > Devices, then retry.',
        }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Failed to install app');
      assert.equal(error.details?.reason, 'xcrun-tool-not-found');
      assert.match(
        String(error.details?.hint),
        /^xcrun could not find devicectl in DEVELOPER_DIR \/Library\/Developer\/CommandLineTools\./,
      );
      return true;
    },
  );
});

test.each([
  'missing DEVELOPER_DIR path: /old',
  'invalid active developer path (/old)',
  'invalid DEVELOPER_DIR path (/old), missing xcrun at: /old/usr/bin/xcrun',
])('classifies xcrun: error: %s as a missing toolchain', (message) => {
  assert.throws(
    () =>
      requireExecSuccess(
        { ...XCRUN_DEVICECTL_NOT_FOUND, stderr: 'xcrun: error: ' + message },
        'Failed to list devices',
      ),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'xcrun-tool-not-found',
  );
});

test('without a developer dir the toolchain hint points at xcode-select', async () => {
  await withCommandHost(
    { host: hostWith({ DEVELOPER_DIR: undefined }), requestEnv: undefined },
    async () => {
      // No cmd/args: the call site only had the result, so xcrun's own stderr identifies the tool.
      assert.throws(
        () => requireExecSuccess(XCRUN_DEVICECTL_NOT_FOUND, 'Failed to list devices'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.details?.developerDir, null);
          assert.match(
            String(error.details?.hint),
            /devicectl in the developer dir selected by xcode-select/,
          );
          return true;
        },
      );
    },
  );
});

test('a request that clears DEVELOPER_DIR is not reported under the daemon one', async () => {
  const host = hostWith({ DEVELOPER_DIR: '/daemon/Developer' });
  // The child runs without a usable DEVELOPER_DIR (xcode-select decides), so the key and report
  // must too, whether the request clears it or carries it unset.
  for (const requestEnv of [{ DEVELOPER_DIR: '' }, { DEVELOPER_DIR: undefined }]) {
    await withCommandHost({ host, requestEnv }, async () => {
      assert.equal((await runCmd(process.execPath, PRINT_DEVELOPER_DIR)).stdout, '');
      assert.equal(commandDeveloperDir(), undefined);
      assert.throws(
        () => requireExecSuccess(XCRUN_DEVICECTL_NOT_FOUND, 'Failed to list devices'),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.details?.developerDir, null);
          assert.match(String(error.details?.hint), /selected by xcode-select/);
          return true;
        },
      );
    });
  }
  await withCommandHost({ host, requestEnv: undefined }, async () => {
    assert.equal(commandDeveloperDir(), '/daemon/Developer');
  });
});

test('a non-xcrun failure keeps the caller hint', () => {
  assert.throws(
    () =>
      requireExecSuccess({ stdout: '', stderr: 'boom', exitCode: 72 }, 'Failed', {
        cmd: 'adb',
        hint: 'caller hint',
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.hint, 'caller hint');
      assert.equal(error.details?.reason, undefined);
      return true;
    },
  );
});

test('runCmdStreaming can forward output without retaining it in the result', async () => {
  let stdout = '';
  let stderr = '';
  const result = await runCmdStreaming(
    process.execPath,
    ['-e', "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 7;"],
    {
      allowFailure: true,
      captureOutput: false,
      onStdoutChunk: (chunk) => {
        stdout += chunk;
      },
      onStderrChunk: (chunk) => {
        stderr += chunk;
      },
    },
  );
  assert.equal(stdout, 'out');
  assert.equal(stderr, 'err');
  assert.deepEqual(result, { stdout: '', stderr: '', exitCode: 7, stdoutBuffer: undefined });
});

test('commandHostEnvironment names the enclosing host and refuses outside one', async () => {
  assert.throws(
    () => commandHostEnvironment(),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'host_environment_unscoped');
      return true;
    },
  );

  const host = hostWith({ AGENT_DEVICE_TEST_HOST: 'yes' });
  await withCommandHost({ host, requestEnv: undefined }, async () => {
    assert.equal(commandHostEnvironment(), host);
  });
});

// Windows reports no signal for a terminated process.
test.skipIf(process.platform === 'win32')(
  'every foreground executor reports the signal that ended the process',
  async () => {
    const kill = ['-e', "process.kill(process.pid, 'SIGKILL')"];
    const options = { allowFailure: true };

    assert.equal((await runCmd(process.execPath, kill, options)).signal, 'SIGKILL');
    assert.equal((await runCmdStreaming(process.execPath, kill, options)).signal, 'SIGKILL');
    assert.equal(runCmdSync(process.execPath, kill, options).signal, 'SIGKILL');

    const exited = await runCmd(process.execPath, ['-e', 'process.exit(3)'], options);
    assert.equal(exited.exitCode, 3);
    assert.equal('signal' in exited, false);
  },
);

test('the streams and error argv stay byte for byte', async () => {
  const echoed =
    '-authenticationKeyPath /secrets/AuthKey_ABCDEF1234.p8 -authenticationKeyID KID12345';
  const result = await runCmdStreaming(process.execPath, [
    '-e',
    `process.stdout.write(${JSON.stringify(echoed)})`,
    '--',
    echoed,
  ]);
  assert.equal(result.stdout, echoed, 'the retained output is untouched');
  const failure = await runCmdStreaming(process.execPath, [
    '-e',
    'process.exit(3)',
    '--',
    echoed,
  ]).catch((error: unknown) => error as AppError);
  assert.ok(failure instanceof AppError, 'the failing run is an AppError');
  assert.deepEqual(
    failure.details?.args,
    ['-e', 'process.exit(3)', '--', echoed],
    'the argv is raw',
  );
});

test('unrefDetachedChannel skips a Bun-shaped channel that lacks unref', () => {
  // Bun exposes the IPC channel without an `unref` method (oven-sh/bun#33593, #5314); an
  // optional chain only guards a missing channel, so the call must check the method.
  const child = {
    channel: {} as ChildProcess['channel'],
    unref: () => {},
  } as unknown as ChildProcess;
  assert.doesNotThrow(() => unrefDetachedChannel(child));
});

test('unrefDetachedChannel unrefs a channel that carries unref', () => {
  let unrefCalls = 0;
  const child = {
    channel: {
      unref: () => {
        unrefCalls += 1;
      },
    },
    unref: () => {},
  } as unknown as ChildProcess;
  unrefDetachedChannel(child);
  assert.equal(unrefCalls, 1);
});

test('async captured output enforces a per-stream byte limit', async () => {
  for (const stream of ['stdout', 'stderr'] as const) {
    const emit = `process.${stream}.write('x'.repeat(Number(process.argv[1])))`;
    const within = await runCmd(process.execPath, ['-e', emit, '128'], { maxBuffer: 128 });
    expect(within[stream]).toHaveLength(128);
    await expect(
      runCmd(process.execPath, ['-e', emit, '129'], { maxBuffer: 128 }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'command_output_limit', stream, maxBuffer: 128 },
    });
  }
  const separate = await runCmd(
    process.execPath,
    ['-e', "process.stdout.write('x'.repeat(128)); process.stderr.write('y'.repeat(128));"],
    { maxBuffer: 128 },
  );
  expect(separate.stdout).toHaveLength(128);
  expect(separate.stderr).toHaveLength(128);
});

test.skipIf(process.platform === 'win32')(
  'an output-limit failure retains bounded output with allowFailure enabled',
  async () => {
    for (const stream of ['stdout', 'stderr'] as const) {
      let child: ReturnType<typeof import('node:child_process').spawn> | undefined;
      let received = '';
      const onChunk = (chunk: string) => {
        received += chunk;
        if (received.length === 128) child?.kill('SIGUSR1');
      };
      await expect(
        runCmdStreaming(
          process.execPath,
          [
            '-e',
            `process.on('SIGUSR1', () => process.${stream}.write('x')); setInterval(() => {}, 1000); process.${stream}.write('x'.repeat(128));`,
          ],
          {
            maxBuffer: 128,
            allowFailure: true,
            onSpawn: (spawned) => {
              child = spawned;
            },
            ...(stream === 'stdout' ? { onStdoutChunk: onChunk } : { onStderrChunk: onChunk }),
          },
        ),
      ).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: {
          reason: 'command_output_limit',
          stream,
          maxBuffer: 128,
          [stream]: 'x'.repeat(128),
        },
      });
    }
  },
);

test('async output limits count raw bytes before decoding text', async () => {
  for (const stream of ['stdout', 'stderr'] as const) {
    for (const bytes of [[0xff], [0xe2, 0x82]]) {
      const result = await runCmd(
        process.execPath,
        ['-e', 'process.' + stream + '.write(Buffer.from(' + JSON.stringify(bytes) + '))'],
        { maxBuffer: bytes.length },
      );
      expect(result[stream]).toBe('\uFFFD');
    }
    await expect(
      runCmd(process.execPath, ['-e', 'process.' + stream + '.write(Buffer.from([0xff, 0xff]))'], {
        maxBuffer: 1,
      }),
    ).rejects.toMatchObject({ details: { reason: 'command_output_limit', stream, maxBuffer: 1 } });
  }
  const binary = await runCmd(
    process.execPath,
    ['-e', 'process.stdout.write(Buffer.from([0xff]))'],
    { binaryStdout: true, maxBuffer: 1 },
  );
  expect(binary.stdoutBuffer).toEqual(Buffer.from([0xff]));
});

test.skipIf(process.platform === 'win32').each([false, true])(
  'deadline retries an unsuccessful output-limit kill (allowFailure=%s)',
  async (allowFailure) => {
    let child: ReturnType<typeof import('node:child_process').spawn> | undefined;
    let forceCleanup: (() => void) | undefined;
    let attempts = 0;
    let received = '';
    const cleanup = setTimeout(() => forceCleanup?.(), 2_000);
    try {
      const result = runCmdStreaming(
        process.execPath,
        [
          '-e',
          "process.on('SIGUSR1', () => process.stdout.write('x')); setInterval(() => {}, 1000); process.stdout.write('x'.repeat(128));",
        ],
        {
          maxBuffer: 128,
          timeoutMs: 1_000,
          allowFailure,
          onSpawn: (spawned) => {
            child = spawned;
            const kill = spawned.kill.bind(spawned);
            forceCleanup = () => {
              if (spawned.exitCode === null && spawned.signalCode === null) kill('SIGKILL');
            };
            spawned.kill = (signal) => {
              if (signal === 'SIGKILL' && ++attempts === 1) return false;
              return kill(signal);
            };
          },
          onStdoutChunk: (chunk) => {
            received += chunk;
            if (received.length === 128) child?.kill('SIGUSR1');
          },
        },
      );
      await expect(result).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        details: { reason: 'command_output_limit', stream: 'stdout', stdout: 'x'.repeat(128) },
      });
      assert.equal(attempts, 2);
    } finally {
      clearTimeout(cleanup);
      forceCleanup?.();
    }
  },
);

test('bounded text output preserves multibyte characters across pipe chunks', async () => {
  const expected = '\u20AC'.repeat(50_000);
  for (const stream of ['stdout', 'stderr'] as const) {
    const result = await runCmd(
      process.execPath,
      ['-e', 'process.' + stream + '.write(String.fromCharCode(0x20ac).repeat(50000))'],
      { maxBuffer: Buffer.byteLength(expected) },
    );
    expect(result[stream]).toBe(expected);
  }
});

test.skipIf(process.platform === 'win32')(
  'graceful shutdown output does not replace an earlier timeout',
  async () => {
    let stdout = '';
    const error = await runCmdStreaming(
      process.execPath,
      [
        '-e',
        [
          "process.on('SIGTERM', () => { process.stderr.write('x'.repeat(129)); clearInterval(keepAlive); });",
          'const keepAlive = setInterval(() => {}, 100);',
          "process.stdout.write('ready');",
        ].join('\n'),
      ],
      {
        timeoutMs: 1_000,
        maxBuffer: 128,
        kill: { signal: 'SIGTERM', graceMs: 1_000 },
        onStdoutChunk: (chunk) => {
          stdout += chunk;
        },
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.equal(stdout, 'ready');
    assert.ok(isCommandTimeoutError(error));
  },
);
