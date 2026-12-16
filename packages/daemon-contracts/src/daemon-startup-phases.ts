/**
 * The daemon startup phase vocabulary and the one typed message that carries it. The launcher opens
 * a Node IPC channel when it spawns the detached child (`stdio: [..., 'ipc']`); the daemon entry
 * reports each phase over it and closes it after `registered`.
 */
const DAEMON_STARTUP_PHASES = Object.freeze([
  'modules-loaded',
  'composition-loaded',
  'lock-acquired',
  'recovery-finished',
  'listening',
  'registered',
] as const);

export type DaemonStartupPhase = (typeof DAEMON_STARTUP_PHASES)[number];

const DAEMON_STARTUP_PHASE_SET: ReadonlySet<string> = new Set<string>(DAEMON_STARTUP_PHASES);

const DAEMON_STARTUP_PROGRESS_MESSAGE_TYPE = 'daemon-startup-phase';

/**
 * One phase report from a daemon child to its launcher. The IPC channel connects exactly one
 * launcher to the child it spawned, so the message needs no sender identity.
 */
export type DaemonStartupProgressMessage = Readonly<{
  type: typeof DAEMON_STARTUP_PROGRESS_MESSAGE_TYPE;
  phase: DaemonStartupPhase;
}>;

function daemonStartupProgressMessage(phase: DaemonStartupPhase): DaemonStartupProgressMessage {
  return { type: DAEMON_STARTUP_PROGRESS_MESSAGE_TYPE, phase };
}

/**
 * The phase one channel message reports. Anything unknown or malformed parses to null, so a
 * receiver never fails a startup over a message it does not recognize.
 */
export function parseDaemonStartupProgressMessage(message: unknown): DaemonStartupPhase | null {
  if (typeof message !== 'object' || message === null) return null;
  const { type, phase } = message as Record<string, unknown>;
  if (type !== DAEMON_STARTUP_PROGRESS_MESSAGE_TYPE) return null;
  return typeof phase === 'string' && DAEMON_STARTUP_PHASE_SET.has(phase)
    ? (phase as DaemonStartupPhase)
    : null;
}

/**
 * The launcher sets this on the detached child it spawns. A process that holds an IPC channel for
 * another reason (a forked host, a test worker) has no mark, so its channel is never used.
 */
export const DAEMON_PROGRESS_CHANNEL_ENV = 'AGENT_DEVICE_DAEMON_PROGRESS_CHANNEL';

/**
 * Where a runtime reports its startup phases. The process entry owns the channel behind it; an
 * embedded host passes none. Reporting never fails a startup.
 */
export type DaemonStartupProgress = Readonly<{
  report(phase: DaemonStartupPhase): void;
  /** Ends reporting after `registered`. */
  close(): void;
}>;

/** The parts of a Node process that carry its IPC channel to the parent. */
export type DaemonStartupProgressProcess = Pick<
  NodeJS.Process,
  'channel' | 'send' | 'connected' | 'disconnect' | 'stderr'
>;

/** The signals that stop a daemon, from its first await until it exits. */
export const DAEMON_STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Owns a daemon's stop signals from before its first await, with one handler per signal that is
 * never removed. Before the runtime starts, a first signal aborts `signal` (a plugin install or a
 * lock wait stops) and a repeat ends the process. Once `started` names the close, a signal closes
 * the runtime, and one that arrived while it started closes it at once.
 */
export function ownDaemonStopSignals(proc: {
  on(signal: (typeof DAEMON_STOP_SIGNALS)[number], listener: () => void): unknown;
  exit(code: number): never;
}): { signal: AbortSignal; started(close: () => void): void } {
  const interrupted = new AbortController();
  let close: (() => void) | undefined;
  const onSignal = () => {
    if (close) close();
    else if (interrupted.signal.aborted) proc.exit(130);
    else interrupted.abort();
  };
  for (const name of DAEMON_STOP_SIGNALS) proc.on(name, onSignal);
  return {
    signal: interrupted.signal,
    started(runtimeClose) {
      close = runtimeClose;
      if (interrupted.signal.aborted) runtimeClose();
    },
  };
}

/**
 * The client's ceiling on one local daemon startup, in milliseconds. `AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS`
 * overrides it. The ceiling is the window a client spends proving readiness before it retires its
 * own launch, so every budget a launch measures against that window is bounded by it. Both the
 * startup loop and the launch's own probe resolve it, so the name is read exactly once here.
 */
export const DAEMON_STARTUP_TIMEOUT_ENV = 'AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS';
export const DAEMON_STARTUP_CEILING_MS = 120_000;

/**
 * The resolved startup ceiling. `undefined` marks a value that is not a positive integer; the
 * caller that owns argument validation reports it, and every budget derived from it falls back
 * to its own floor rather than acting on a malformed one.
 */
export function resolveDaemonStartupTimeoutMs(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env[DAEMON_STARTUP_TIMEOUT_ENV]?.trim();
  if (raw === undefined || raw === '') return DAEMON_STARTUP_CEILING_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Whether a daemon was started on its own host rather than launched by a client. A launched child
 * reports progress on the channel; a hosted attachment is bound to the booking its launcher made.
 */
export function isStandaloneDaemon(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    env[DAEMON_PROGRESS_CHANNEL_ENV] !== '1' && env.AGENT_DEVICE_HOSTED_ATTACHMENT === undefined
  );
}

/**
 * The launch channel of the daemon process `proc`. Without the launcher's mark in `env` or a
 * channel, reporting is a no-op. The channel is unref'd so it never holds the daemon alive. A
 * failed send (launcher gone) writes one stderr line: the callback form keeps it out of the
 * uncaughtException handler, which would otherwise end the daemon.
 */
export function openDaemonStartupProgress(
  env: Readonly<Record<string, string | undefined>>,
  proc: DaemonStartupProgressProcess,
): DaemonStartupProgress {
  const { channel, send } = proc;
  if (env[DAEMON_PROGRESS_CHANNEL_ENV] !== '1' || !channel || !send) {
    return { report() {}, close() {} };
  }
  channel.unref();
  let failed = false;
  return {
    report(phase) {
      if (failed || !proc.connected) return;
      send.call(proc, daemonStartupProgressMessage(phase), (error: Error | null) => {
        if (!error || failed) return;
        failed = true;
        proc.stderr.write(`Daemon startup phase report failed: ${error.message}\n`);
      });
    },
    close() {
      if (proc.connected) proc.disconnect();
    },
  };
}
