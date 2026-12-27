import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { runCmdBackground, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { ApksimProcesses, launchOptions } from './lifecycle.ts';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { unavailableControl } from './control.ts';
import { controlFailure } from './control.fixtures.ts';

const state = vi.hoisted(() => ({ base: '/test/apksim' }));
vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: (name: string) => state.base + '/' + name,
}));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: vi.fn(),
}));

const { kill, release } = vi.hoisted(() => ({
  kill: vi.fn(),
  release: vi.fn(async () => {}),
}));
vi.mock('@agent-device/host-kit/process', async (original) => ({
  ...(await original<typeof import('@agent-device/host-kit/process')>()),
  signalProcessGroupBestEffort: kill,
}));
let pinned: (line: string) => Promise<Buffer>;
let linkReply = '';
vi.mock('./owner.ts', () => ({
  reserveApksim: () => release,
  registerApksimOwner: () => ({ control: pinned, current: () => true, release: async () => {} }),
}));

function launch(
  pong = 'pong',
  processes = new ApksimProcesses(),
  instance = 'demo',
  link?: string,
  packageName = 'dev.example',
) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = Promise.withResolvers<Awaited<ExecBackgroundResult['wait']>>();
  const end = (exitCode: number) => exit.resolve({ exitCode, stdout: '', stderr: '' });
  const child = { stdout, stderr, pid: 12345 } as unknown as ExecBackgroundResult['child'];
  vi.mocked(runCmdBackground).mockReturnValueOnce({ child, wait: exit.promise });
  const control = vi.fn(async (line: string) => {
    if (line === 'quit') end(0);
    if (line.startsWith('am ')) return Buffer.from(linkReply);
    return Buffer.from(pong);
  });
  pinned = control;
  kill.mockReset().mockImplementation(() => end(1));
  const controller = new AbortController();
  const started = processes.launch(
    '/cli/android',
    instance,
    packageName,
    ['--headless'],
    control,
    controller.signal,
    link,
  );
  return { started, processes, stdout, stderr, end, control, controller };
}

test('a launch whose reservation cannot be given back ends the run it started', async () => {
  const run = launch();
  run.stdout.write('DROIDSIM-RUN idle');
  release.mockRejectedValue(new Error('release failed'));
  onTestFinished(() => void release.mockReset());
  await expect(run.processes.reserved('demo', () => run.started)).rejects.toThrow('release failed');
  expect(run.control.mock.calls.map(([line]) => line)).toEqual(['ping', 'quit']);
  expect(run.processes.owns('demo', 'dev.example')).toBe(false);
});

test('launch waits for a complete idle marker and ping, then close stops only this instance', async () => {
  const run = launch();
  run.stderr.write('DROIDSIM-');
  run.stdout.write('other stream');
  await new Promise((resolve) => setImmediate(resolve));
  expect(run.control).not.toHaveBeenCalled();
  run.stderr.write('RUN idle\n');
  await run.started;
  expect(vi.mocked(runCmdBackground).mock.lastCall?.[0]).toBe('/cli/android');
  expect(run.control.mock.calls.map(([line]) => line)).toEqual(['ping']);
  const other = launch('pong', run.processes, 'other');
  other.stdout.write('DROIDSIM-RUN idle');
  await other.started;
  expect(run.processes.owns('other', 'dev.example')).toBe(true);
  await run.processes.stop('other');
  expect(other.control.mock.calls.map(([line]) => line)).toEqual(['ping', 'quit']);
  expect(run.processes.owns('other', 'dev.example')).toBe(false);
  expect(run.control).toHaveBeenCalledTimes(1);
  await expect(run.processes.stop('demo', 'dev.other')).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  expect(run.processes.owns('demo', 'dev.example')).toBe(true);
  await run.processes.shutdown();
  await run.processes.shutdown();
  expect(run.control.mock.calls.map(([line]) => line)).toEqual(['ping', 'quit']);
});

test('a cold link starts the only activity and waits until it is idle', async () => {
  linkReply = 'Status: ok\nActivity: dev.example/.LinkActivity\n';
  const run = launch('pong', undefined, 'demo', 'teta://item');
  const done = vi.fn();
  void run.started.then(done);
  run.stdout.write('DROIDSIM-RUN bound pkg=dev.example');
  const link =
    'am ["start","-W","-a","android.intent.action.VIEW","-d","teta://item","-p","dev.example"]';
  await vi.waitFor(() =>
    expect(run.control.mock.calls.map(([line]) => line)).toEqual(['ping', link]),
  );
  expect(vi.mocked(runCmdBackground).mock.lastCall?.[1]).toEqual([
    'apksim',
    '--',
    'run',
    'dev.example',
    '--instance',
    'demo',
    '--no-activity',
    '--headless',
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(done).not.toHaveBeenCalled();
  run.stdout.write('DROIDSIM-RUN idle component=dev.example/.LinkActivity');
  await run.started;
  expect(run.processes.owns('demo', 'dev.example')).toBe(true);
});

test('a cold link the app does not open stops the process', async () => {
  linkReply = 'Status: ok\n';
  const run = launch('pong', undefined, 'demo', 'teta://item');
  run.stdout.write('DROIDSIM-RUN bound pkg=dev.example');
  await expect(run.started).rejects.toMatchObject({
    details: { reason: 'android_apksim_link_not_opened' },
  });
  expect(run.control.mock.lastCall?.[0]).toBe('quit');
  expect(run.processes.owns('demo', 'dev.example')).toBe(false);
});

test.each([
  ['link send after the bind', 'teta://item', 'DROIDSIM-RUN bound pkg=dev.example', 'am '],
  ['ping after idle', undefined, 'DROIDSIM-RUN idle', 'ping'],
])('a refused %s may follow a changed device', async (_name, link, marker, refused) => {
  const run = launch('pong', undefined, 'demo', link);
  run.control.mockImplementation(async (line: string) => {
    if (line === 'quit') run.end(0);
    if (!line.startsWith(refused)) return Buffer.from('pong');
    // The socket is gone because the app exited, without a crash report.
    run.end(1);
    throw unavailableControl();
  });
  run.stdout.write(marker);
  await expect(run.started).rejects.toMatchObject({
    details: {
      reason: 'android_apksim_control_unavailable',
      dispatched: 'unknown',
      dispatchedSteps: 1,
    },
  });
  expect(run.processes.owns('demo', 'dev.example')).toBe(false);
});

test('startup exit and bad ping do not publish a running app', async () => {
  const exited = launch();
  exited.end(2);
  await expect(exited.started).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { exitCode: 2 },
  });
  expect(exited.control).not.toHaveBeenCalled();
  expect(exited.processes.owns('demo', 'dev.example')).toBe(false);
  const bad = launch('wrong');
  bad.stdout.write('DROIDSIM-RUN idle');
  await expect(bad.started).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(bad.processes.owns('demo', 'dev.example')).toBe(false);
  expect(bad.control.mock.calls.map(([line]) => line)).toEqual(['ping']);
  expect(kill).toHaveBeenCalledWith(12345, 'SIGKILL');
});

test('cancellation before idle releases the process', async () => {
  vi.mocked(runCmdBackground).mockClear();
  const run = launch();
  await vi.waitFor(() => expect(runCmdBackground).toHaveBeenCalled());
  run.controller.abort();
  await expect(run.started).rejects.toMatchObject({ name: 'AbortError' });
  expect(run.control).not.toHaveBeenCalled();
  expect(kill).toHaveBeenCalledWith(12345, 'SIGKILL');
});

test('an occupied instance reports the exact recovery command without stopping it', async () => {
  const control = vi.fn(async () => Buffer.from('pong'));
  await expect(
    new ApksimProcesses().requireStopped('demo', control, new AbortController().signal),
  ).rejects.toMatchObject({
    code: 'DEVICE_IN_USE',
    details: {
      hint: 'To attach to an app that Agent Device did not launch, run a plain open with the package it runs, without a link, a relaunch or launch options. If the instance is orphaned, run ANDROID_CLI_APKSIM=1 android apksim -- ctl demo quit.',
    },
  });
  expect(control).toHaveBeenCalledTimes(1);
  expect(control).toHaveBeenCalledWith('ping', expect.any(AbortSignal));
});

function openInput(launchArgs: string[]): OpenApplicationInput {
  return {
    target: 'dev.example',
    positionals: ['dev.example'],
    appBundleId: 'dev.example',
    surface: 'app',
    hasExistingSession: false,
    relaunch: false,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/state',
    execution: { launchArgs },
  };
}

test('intent extras follow the simulator options behind one separator', () => {
  expect(
    launchOptions(
      openInput([
        '--es',
        'token',
        'abc',
        '--window',
        '--ez',
        'reset',
        'false',
        '--profile=tablet',
        '--ei',
        'count',
        '-2147483648',
        '--ei',
        'limit',
        '2147483647',
        '--es',
        'empty',
        '',
      ]),
    ).args,
  ).toEqual([
    '--window',
    '--profile',
    'tablet',
    '--',
    '--es',
    'token',
    'abc',
    '--ez',
    'reset',
    'false',
    '--ei',
    'count',
    '-2147483648',
    '--ei',
    'limit',
    '2147483647',
    '--es',
    'empty',
    '',
  ]);
  expect(launchOptions(openInput(['--fresh'])).args).toEqual(['--headless']);
});

test('an extra value that reads like a simulator option stays a value', () => {
  expect(launchOptions(openInput(['--es', 'mode', '--fresh']))).toEqual({
    fresh: false,
    args: ['--headless', '--', '--es', 'mode', '--fresh'],
  });
});

test.each([
  ['a string extra without a value', ['--window', '--es', 'token'], 1],
  ['an extra without a key', ['--ez'], 0],
  ['an empty key', ['--es', '', 'secret'], 0],
  ['a null byte in a key', ['--es', 'q7Lm\u00002xVb', 'home'], 0],
  ['a null byte in a value', ['--window', '--es', 'route', 'q7Lm\u00002xVb'], 1],
  ['a boolean in upper case', ['--ez', 'reset', 'TRUE'], 0],
  ['a decimal integer extra', ['--es', 'route', 'home', '--ei', 'count', '1.5'], 3],
  ['a hexadecimal integer extra', ['--ei', 'count', '0x10'], 0],
  ['an integer above 32 bits', ['--ei', 'count', '2147483648'], 0],
  ['an integer below 32 bits', ['--ei', 'count', '-2147483649'], 0],
])('%s is refused before launch and the error omits its words', (_name, launchArgs, index) => {
  let refusal: unknown;
  try {
    launchOptions(openInput(launchArgs));
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toMatchObject({
    code: 'INVALID_ARGS',
    details: { flag: launchArgs[index], index },
  });
  const report = JSON.stringify([String(refusal), refusal]);
  for (const word of launchArgs
    .slice(index + 1)
    .flatMap((arg) => arg.split('\0').filter(Boolean))) {
    expect(report).not.toContain(word);
  }
});

test('intent extras with a link are refused before launch', () => {
  expect(() => launchOptions(openInput(['--es', 'route', 'home']), 'teta://item')).toThrow(
    expect.objectContaining({ code: 'INVALID_ARGS', details: { dispatched: 'no' } }),
  );
});

test('extra types the simulator does not read stay unsupported', () => {
  expect(() => launchOptions(openInput(['--el', 'count', '5']))).toThrow(
    expect.objectContaining({ code: 'UNSUPPORTED_OPERATION' }),
  );
});

describe('an app that crashes', () => {
  let report: string;
  const noAnswer = async () => await Promise.reject(unavailableControl());
  const signal = new AbortController().signal;

  beforeEach(async () => {
    // A wait for the next launch must not see the calls of earlier tests.
    vi.mocked(runCmdBackground).mockClear();
    const base = await fs.realpath(await mkdtempForTest('ad-crash-'));
    const previous = state.base;
    state.base = base;
    onTestFinished(async () => {
      state.base = previous;
      await fs.rm(base, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(base, 'demo'));
    report = path.join(base, 'demo', 'last_crash.txt');
  });

  const writeReport = async () => await fs.writeFile(report, 'reason: private text');

  async function running() {
    const run = launch();
    run.stdout.write('DROIDSIM-RUN idle');
    await run.started;
    return { ...run, command: run.processes.reportCrashes('demo', noAnswer) };
  }

  test('the next command names its report until the app opens again', async () => {
    const run = await running();
    // The socket goes first, and the process exits after it wrote the report.
    const failing = run.command('dump-views', signal);
    await writeReport();
    run.end(1);
    const failure = await failing.catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'The app crashed on apksim.',
      details: {
        reason: 'android_apksim_app_crashed',
        crashReportPath: report,
        dispatched: 'no',
        hint: `Read the crash report at ${report}. Then run open dev.example to start the app again.`,
      },
    });
    expect(JSON.stringify(failure)).not.toContain('private text');
    const crash = { path: report, packageName: 'dev.example' };
    expect(await run.processes.crashReport('demo', undefined)).toEqual(crash);
    expect(await run.processes.crashReport('demo', 'dev.example')).toEqual(crash);
    expect(await run.processes.crashReport('demo', 'dev.other')).toBeUndefined();
    expect(await run.processes.crashReport('other', undefined)).toBeUndefined();
    await fs.rm(report);
    // A same-size rewrite can reuse the inode within one ctime tick, which file identity cannot tell apart.
    await fs.writeFile(report, 'reason: a later crash');
    expect(await run.processes.crashReport('demo', undefined)).toBeUndefined();

    const again = launch('pong', run.processes);
    again.stdout.write('DROIDSIM-RUN idle');
    await again.started;
    again.end(0);
    expect(await run.processes.crashReport('demo', undefined)).toBeUndefined();
  });

  test('a failed launch of another app keeps its report to that launch', async () => {
    const first = await running();
    // An open of another package stops the running app first.
    await first.processes.stop('demo');
    const other = launch('pong', first.processes, 'demo', undefined, 'dev.other');
    await vi.waitFor(() => expect(runCmdBackground).toHaveBeenCalledTimes(2));
    await writeReport();
    other.end(1);
    await expect(other.started).rejects.toMatchObject({
      details: {
        reason: 'android_apksim_app_crashed',
        crashReportPath: report,
        hint: `Read the crash report at ${report}. Then run open dev.other to start the app again.`,
      },
    });
    await expect(first.command('press', signal)).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
    expect(await first.processes.crashReport('demo', 'dev.example')).toBeUndefined();
    expect(await first.processes.crashReport('demo', undefined)).toBeUndefined();
  });

  test('a failed launch of another app ends the earlier crash of the open app', async () => {
    const first = await running();
    await writeReport();
    first.end(1);
    expect(await first.processes.crashReport('demo', 'dev.example')).toMatchObject({
      path: report,
    });
    // The other app exits during its launch without a report of its own.
    const other = launch('pong', first.processes, 'demo', undefined, 'dev.other');
    other.end(1);
    await expect(other.started).rejects.toMatchObject({
      message: 'apksim exited during launch.',
    });
    await expect(first.command('press', signal)).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
    expect(await first.processes.crashReport('demo', undefined)).toBeUndefined();
  });

  test('a close ends the crash of an app that has already exited', async () => {
    const run = await running();
    await writeReport();
    run.end(1);
    expect(await run.processes.crashReport('demo', undefined)).toMatchObject({ path: report });
    await run.processes.stop('demo', 'dev.example');
    expect(await run.processes.crashReport('demo', undefined)).toBeUndefined();
    await expect(run.command('press', signal)).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
  });

  test.skipIf(process.platform === 'win32')(
    'a command that fails while the socket listens does not wait for an exit',
    async () => {
      const run = await running();
      const server = net.createServer((socket) => socket.destroy());
      server.listen(path.join(path.dirname(report), 'control.sock'));
      await once(server, 'listening');
      onTestFinished(() => void server.close());
      // A timeout or a garbled reply: the app may still be alive, so nothing waits for an exit.
      const failed = await controlFailure('garbled\n');
      const command = run.processes.reportCrashes('demo', async () => await Promise.reject(failed));
      const started = Date.now();
      await expect(command('dump-views', signal)).rejects.toBe(failed);
      expect(Date.now() - started).toBeLessThan(1000);
      run.end(0);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a report that cannot be read safely fails the launch at once',
    async () => {
      const run = launch();
      await vi.waitFor(() => expect(runCmdBackground).toHaveBeenCalled());
      await writeReport();
      await fs.chmod(path.dirname(report), 0o777);
      run.end(1);
      await expect(run.started).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'Untrusted APKSim directory.',
      });
      await fs.chmod(path.dirname(report), 0o700);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a lost reply may have reached the app, and an answered command is not a crash',
    async () => {
      const run = await running();
      await writeReport();
      run.end(1);
      const garbled = await controlFailure('garbled\n');
      const lost = run.processes.reportCrashes('demo', async () => {
        throw garbled;
      });
      await expect(lost('input tap 1 1', signal)).rejects.toMatchObject({
        details: { reason: 'android_apksim_app_crashed', dispatched: 'unknown' },
      });
      const foreign = new Error('Another process owns this APKSim instance.');
      const inUse = run.processes.reportCrashes('demo', async () => {
        throw foreign;
      });
      await expect(inUse('ping', signal)).rejects.toBe(foreign);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a rejected command does not wait for an exit',
    async () => {
      const run = await running();
      const rejected = await controlFailure('ERR busy\n');
      const command = run.processes.reportCrashes(
        'demo',
        async () => await Promise.reject(rejected),
      );
      await expect(command('input tap 1 1', signal)).rejects.toBe(rejected);
      run.end(0);
    },
  );

  test.each([
    { when: 'a stop', whileRunning: writeReport, end: 'stop' },
    { when: 'a kill that leaves an old report', beforeLaunch: writeReport, end: 137 },
    { when: 'an exit without a report', end: 1 },
    { when: 'a link in place of the report', whileRunning: linkReport, end: 1 },
  ])('$when is not a crash', async ({ beforeLaunch, whileRunning, end }) => {
    await beforeLaunch?.();
    const run = await running();
    await whileRunning?.();
    if (typeof end === 'number') run.end(end);
    else await run.processes.stop('demo');
    await expect(run.command('dump-views', signal)).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
  });

  async function linkReport() {
    await fs.writeFile(report + '.target', '');
    await fs.symlink(report + '.target', report);
  }

  test.each([{ link: undefined }, { link: 'teta://item' }])(
    'a launch that crashes names its report, link $link',
    async ({ link }) => {
      const run = launch('pong', undefined, 'demo', link);
      await vi.waitFor(() => expect(runCmdBackground).toHaveBeenCalled());
      await writeReport();
      run.end(1);
      await expect(run.started).rejects.toMatchObject({
        details: {
          reason: 'android_apksim_app_crashed',
          crashReportPath: report,
          dispatched: 'unknown',
        },
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a crash while the link opens names its report',
    async () => {
      const garbled = await controlFailure('garbled\n');
      const run = launch('pong', undefined, 'demo', 'teta://item');
      run.control.mockImplementation(async (line) => {
        if (line === 'ping') return Buffer.from('pong');
        await writeReport();
        run.end(1);
        throw garbled;
      });
      run.stdout.write('DROIDSIM-RUN bound pkg=dev.example');
      await expect(run.started).rejects.toMatchObject({
        details: { reason: 'android_apksim_app_crashed', crashReportPath: report },
      });
    },
  );
});
