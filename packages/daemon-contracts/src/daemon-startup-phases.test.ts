import { expect, test, vi } from 'vitest';
import {
  DAEMON_PROGRESS_CHANNEL_ENV,
  DAEMON_STARTUP_CEILING_MS,
  DAEMON_STARTUP_TIMEOUT_ENV,
  DAEMON_STOP_SIGNALS,
  isStandaloneDaemon,
  openDaemonStartupProgress,
  ownDaemonStopSignals,
  parseDaemonStartupProgressMessage,
  resolveDaemonStartupTimeoutMs,
  type DaemonStartupProgressProcess,
} from '@agent-device/daemon-contracts/daemon-startup-phases';

const marked = { [DAEMON_PROGRESS_CHANNEL_ENV]: '1' };

function fakeProcess(options: { channel?: boolean; sendError?: Error } = {}) {
  const sent: unknown[] = [];
  const stderr: string[] = [];
  const unref = vi.fn();
  const proc = {
    connected: options.channel !== false,
    channel: options.channel === false ? undefined : { unref },
    send: (message: unknown, callback: (error: Error | null) => void) => {
      sent.push(message);
      callback(options.sendError ?? null);
      return true;
    },
    disconnect: vi.fn(() => {
      proc.connected = false;
    }),
    stderr: { write: (chunk: string) => stderr.push(chunk) },
  };
  return { proc, sent, stderr, unref };
}

const asProcess = (proc: unknown) => proc as DaemonStartupProgressProcess;

test('a marked launch channel carries each phase, in order, and is unrefed', () => {
  const { proc, sent, unref } = fakeProcess();
  const progress = openDaemonStartupProgress(marked, asProcess(proc));
  progress.report('modules-loaded');
  progress.report('lock-acquired');
  expect(sent.map(parseDaemonStartupProgressMessage)).toEqual(['modules-loaded', 'lock-acquired']);
  expect(unref).toHaveBeenCalledOnce();
});

test('closing ends reporting and disconnects once', () => {
  const { proc, sent } = fakeProcess();
  const progress = openDaemonStartupProgress(marked, asProcess(proc));
  progress.close();
  progress.close();
  progress.report('registered');
  expect(proc.disconnect).toHaveBeenCalledOnce();
  expect(sent).toEqual([]);
});

test('an IPC channel without the launcher mark is never used', () => {
  const { proc, sent, unref } = fakeProcess();
  const progress = openDaemonStartupProgress({}, asProcess(proc));
  progress.report('modules-loaded');
  progress.close();
  expect(sent).toEqual([]);
  expect(unref).not.toHaveBeenCalled();
  expect(proc.disconnect).not.toHaveBeenCalled();
});

test('a marked process without a channel reports nothing', () => {
  const { proc, sent } = fakeProcess({ channel: false });
  const progress = openDaemonStartupProgress(marked, asProcess(proc));
  progress.report('modules-loaded');
  progress.close();
  expect(sent).toEqual([]);
});

test('a failed send writes one stderr line and stops reporting', () => {
  const { proc, sent, stderr } = fakeProcess({ sendError: new Error('channel closed') });
  const progress = openDaemonStartupProgress(marked, asProcess(proc));
  progress.report('modules-loaded');
  progress.report('lock-acquired');
  expect(sent).toHaveLength(1);
  expect(stderr).toEqual(['Daemon startup phase report failed: channel closed\n']);
});

test.each([
  'modules-loaded',
  'composition-loaded',
  'lock-acquired',
  'recovery-finished',
  'listening',
  'registered',
] as const)('the %s phase message parses', (phase) => {
  const { proc, sent } = fakeProcess();
  openDaemonStartupProgress(marked, asProcess(proc)).report(phase);
  expect(parseDaemonStartupProgressMessage(sent[0])).toBe(phase);
});

test.each([
  ['null', null],
  ['a string', 'daemon-startup-phase'],
  ['an unknown type', { type: 'heartbeat', phase: 'listening' }],
  ['an unknown phase', { type: 'daemon-startup-phase', phase: 'heartbeat' }],
  ['a non-string phase', { type: 'daemon-startup-phase', phase: 7 }],
])('parsing ignores %s', (_name, message) => {
  expect(parseDaemonStartupProgressMessage(message)).toBeNull();
});

test.each([
  ['a daemon started on its own host', {}, true],
  ['a daemon a client launched', marked, false],
  ['a hosted-attachment daemon', { AGENT_DEVICE_HOSTED_ATTACHMENT: 'attachment' }, false],
])('%s is standalone: %s', (_label, env, standalone) => {
  expect(isStandaloneDaemon(env)).toBe(standalone);
});

test.each([
  ['no variable', undefined, DAEMON_STARTUP_CEILING_MS],
  ['an empty value', '', DAEMON_STARTUP_CEILING_MS],
  ['a padded positive integer', ' 4500 ', 4_500],
  // A value the startup loop refuses as INVALID_ARGS must not become a budget here: the
  // resolution reports no ceiling and each budget keeps its own floor or default.
  ['zero', '0', undefined],
  ['a negative integer', '-5', undefined],
  ['a fraction', '12.5', undefined],
  ['not a number', 'abc', undefined],
])('the startup ceiling resolves %s to %s', (_label, raw, expected) => {
  expect(resolveDaemonStartupTimeoutMs({ [DAEMON_STARTUP_TIMEOUT_ENV]: raw })).toBe(expected);
});

/** A process stand-in whose signals the test delivers by name. */
function signalProcess() {
  const listeners = new Map<string, () => void>();
  const exits: number[] = [];
  const proc = {
    on: (signal: string, listener: () => void) => listeners.set(signal, listener),
    exit: ((code: number) => exits.push(code)) as (code: number) => never,
  };
  return { proc, exits, deliver: (signal: string) => listeners.get(signal)!() };
}

test('every stop signal has a handler from the start', () => {
  const { proc, deliver } = signalProcess();
  const signals = ownDaemonStopSignals(proc);
  for (const signal of DAEMON_STOP_SIGNALS) expect(() => deliver(signal)).not.toThrow();
  expect(signals.signal.aborted).toBe(true);
});

test('a signal during startup aborts it and closes the runtime once it has started', () => {
  const { proc, deliver, exits } = signalProcess();
  const signals = ownDaemonStopSignals(proc);
  deliver('SIGHUP');
  const close = vi.fn();
  signals.started(close);
  expect(close).toHaveBeenCalledTimes(1);
  expect(exits).toEqual([]);
});

test('a repeat signal during startup ends the process', () => {
  const { proc, deliver, exits } = signalProcess();
  ownDaemonStopSignals(proc);
  deliver('SIGINT');
  deliver('SIGTERM');
  expect(exits).toEqual([130]);
});

test('after startup a signal closes the runtime', () => {
  const { proc, deliver, exits } = signalProcess();
  const signals = ownDaemonStopSignals(proc);
  const close = vi.fn();
  signals.started(close);
  expect(close).not.toHaveBeenCalled();
  deliver('SIGTERM');
  expect(close).toHaveBeenCalledTimes(1);
  expect(exits).toEqual([]);
});
