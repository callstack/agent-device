import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { runCmdBackground, type ExecBackgroundResult } from '@agent-device/host-kit/command';
import { ApksimProcesses } from './lifecycle.ts';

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
vi.mock('./owner.ts', () => ({
  registerApksimOwner: () => ({ control: pinned, current: () => true, release: async () => {} }),
}));

function launch(pong = 'pong', processes = new ApksimProcesses(), instance = 'demo') {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = Promise.withResolvers<Awaited<ExecBackgroundResult['wait']>>();
  const end = (exitCode: number) => exit.resolve({ exitCode, stdout: '', stderr: '' });
  const child = { stdout, stderr, pid: 12345 } as unknown as ExecBackgroundResult['child'];
  vi.mocked(runCmdBackground).mockReturnValueOnce({ child, wait: exit.promise });
  const control = vi.fn(async (line: string) => {
    if (line === 'quit') end(0);
    return Buffer.from(pong);
  });
  pinned = control;
  kill.mockReset().mockImplementation(() => end(1));
  const controller = new AbortController();
  const started = processes.launch(
    instance,
    'dev.example',
    ['--headless'],
    control,
    controller.signal,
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
