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

/**
 * The launch channel of the daemon process `proc`. Without the launcher's mark in `env` or a
 * channel, reporting is a no-op. The channel is unref'd so it never holds the daemon alive. A
 * failed send (launcher gone) writes one stderr line: the callback form keeps it out of the
 * uncaughtException handler, which would otherwise end the daemon.
 */
/**
 * Whether a daemon was started on its own host rather than launched by a client. A launched child
 * reports progress on the channel; a hosted attachment is bound to the booking its launcher made.
 */
export function isStandaloneDaemon(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    env[DAEMON_PROGRESS_CHANNEL_ENV] !== '1' && env.AGENT_DEVICE_HOSTED_ATTACHMENT === undefined
  );
}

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
