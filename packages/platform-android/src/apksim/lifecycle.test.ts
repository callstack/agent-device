import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { runCmdBackground, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import { ApksimProcesses, launchOptions } from './lifecycle.ts';
import { unavailableControl } from './control.ts';

vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: (name: string) => '/test/apksim/' + name,
}));

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdBackground: vi.fn(),
}));

const { kill } = vi.hoisted(() => ({ kill: vi.fn() }));
vi.mock('@agent-device/host-kit/process', async (original) => ({
  ...(await original<typeof import('@agent-device/host-kit/process')>()),
  signalProcessGroupBestEffort: kill,
}));
let pinned: (line: string) => Promise<Buffer>;
let linkReply = '';
vi.mock('./owner.ts', () => ({
  registerApksimOwner: () => ({ control: pinned, current: () => true, release: async () => {} }),
}));

function launch(
  pong = 'pong',
  processes = new ApksimProcesses(),
  instance = 'demo',
  link?: string,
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
    'dev.example',
    ['--headless'],
    control,
    controller.signal,
    link,
  );
  return { started, processes, stdout, stderr, end, control, controller };
}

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
    if (line.startsWith(refused)) throw unavailableControl();
    return Buffer.from('pong');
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
  const run = launch();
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
      hint: 'If the instance is orphaned, run ANDROID_CLI_APKSIM=1 android apksim -- ctl demo quit.',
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
