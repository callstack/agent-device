import net from 'node:net';
import { isIosFamily } from '@agent-device/kernel/device';
import { isCoreDeviceRunnerTarget } from './apple-runner-platform.ts';
import { hostEnvironment, emitDiagnostic } from './host.ts';
import {
  decodeRunnerResponseBody,
  isRunnerResponseOk,
  withRunnerCommandId,
} from './runner-contract.ts';
import { currentRunnerLeaseOwnerToken, writeRunnerLease } from './runner-lease.ts';
import { sendRunnerCommandOnce } from './runner-transport.ts';
import {
  isRunnerMainThreadOccupied,
  type RunnerSession,
  type RunnerListenerWatch,
  type RunnerRetention,
} from './runner-session-types.ts';

const LISTENER_CONNECT_TIMEOUT_MS = 500;
const RETAINED_IDLE_STOP_DEFAULT_MS = 5 * 60_000;
/** The runner's own stop is the fallback, so it comes after this daemon's timer. */
const RUNNER_SELF_STOP_GRACE_MS = 5_000;
const RUNNER_SELF_STOP_REQUEST_TIMEOUT_MS = 5_000;

type RetainableRunnerSession = Pick<
  RunnerSession,
  | 'device'
  | 'deviceId'
  | 'sessionId'
  | 'endpoint'
  | 'launch'
  | 'xctestrunArtifact'
  | 'state'
  | 'runnerMainThreadBusy'
  | 'commandCharges'
  | 'listenerWatch'
  | 'retention'
>;

type StopRetainedRunner = (
  retention: RunnerRetention,
  reason: 'idle_timeout' | 'listener_lost',
) => Promise<void>;

/** Observes one serving generation; a lost connection is never attached to a replacement. */
export function observeRunnerListener(
  session: RunnerSession,
  onLost: () => Promise<void> | undefined,
): void {
  if (session.state !== 'ready' || !needsListenerWatch(session) || session.listenerWatch) return;
  const socket = net.connect(session.endpoint.port, '127.0.0.1');
  socket.unref();
  const { promise: ready, resolve: settle } = Promise.withResolvers<boolean>();
  const connectTimer = setTimeout(() => socket.destroy(), LISTENER_CONNECT_TIMEOUT_MS);
  connectTimer.unref();
  const watch: RunnerListenerWatch = {
    lost: false,
    // Set on connect: only a connected watch's close proves the listener died.
    connected: false,
    ready,
    close() {
      clearTimeout(connectTimer);
      watch.lost = true;
      settle(false);
      socket.removeAllListeners();
      socket.on('error', () => {});
      socket.destroy();
    },
  };
  session.listenerWatch = watch;
  socket.on('connect', () => {
    clearTimeout(connectTimer);
    watch.connected = true;
    settle(true);
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    clearTimeout(connectTimer);
    watch.lost = true;
    settle(false);
    void onLost()?.catch((error: unknown) => {
      emitDiagnostic({
        level: 'warn',
        phase: 'ios_runner_warm_stop_failed',
        data: { deviceId: session.deviceId, sessionId: session.sessionId, error: String(error) },
      });
    });
  });
}

/** Retains a ready generation already observed by its listener connection, with one idle timer. */
export async function retainRunnerSession(
  session: RetainableRunnerSession,
  stop: StopRetainedRunner,
  env: NodeJS.ProcessEnv = hostEnvironment().env,
): Promise<boolean> {
  if (
    session.state !== 'ready' ||
    isRunnerMainThreadOccupied(session) ||
    session.commandCharges.hasOutstandingCharges
  )
    return false;
  if (needsListenerWatch(session)) {
    const watch = session.listenerWatch;
    if (!watch || !(await watch.ready) || watch.lost) return false;
  }
  const idleMs = resolveRunnerIdleStopMs(env);
  if (
    isCoreDeviceRunnerTarget(session.device) &&
    !(await prepareDeviceRunnerToIdle(session, idleMs))
  )
    return false;
  if (
    session.state !== 'ready' ||
    isRunnerMainThreadOccupied(session) ||
    session.commandCharges.hasOutstandingCharges
  )
    return false;
  session.retention?.cancel();
  let timer: NodeJS.Timeout | undefined;
  const retention: RunnerRetention = {
    cancel() {
      clearTimeout(timer);
      if (session.retention === retention) session.retention = undefined;
    },
  };
  session.retention = retention;
  if (idleMs > 0) {
    timer = setTimeout(() => {
      void stop(retention, 'idle_timeout').catch((error: unknown) => {
        emitDiagnostic({
          level: 'warn',
          phase: 'ios_runner_idle_stop_failed',
          data: { deviceId: session.deviceId, sessionId: session.sessionId, error: String(error) },
        });
      });
    }, idleMs);
    timer.unref();
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_idle_stop_scheduled',
      data: { deviceId: session.deviceId, sessionId: session.sessionId, idleMs },
    });
  }
  return true;
}

/**
 * A runner on a phone outlives a daemon that crashed, and an unplugged phone, so it gets its own idle
 * stop before it is kept. False means that the runner must be stopped now.
 */
async function prepareDeviceRunnerToIdle(
  session: RetainableRunnerSession,
  idleMs: number,
): Promise<boolean> {
  // The next session can name another runner file, or none.
  if (session.xctestrunArtifact?.cache === 'external') return false;
  try {
    const lease = session.launch.local?.lease;
    if (lease) {
      if (currentRunnerLeaseOwnerToken(session.deviceId) !== lease.ownerToken) return false;
      writeRunnerLease({ ...lease, keptAfterClose: true });
    }
    if (idleMs === 0) return true;
    const response = await sendRunnerCommandOnce(
      session.device,
      session.endpoint,
      withRunnerCommandId({ command: 'idleStop', durationMs: idleMs + RUNNER_SELF_STOP_GRACE_MS }),
      RUNNER_SELF_STOP_REQUEST_TIMEOUT_MS,
    );
    if (isRunnerResponseOk(decodeRunnerResponseBody(await response.text()))) return true;
    throw new Error('The runner refused its idle stop.');
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_self_stop_unconfirmed',
      data: { deviceId: session.deviceId, sessionId: session.sessionId, error: String(error) },
    });
    return false;
  }
}

function needsListenerWatch(session: Pick<RunnerSession, 'device'>): boolean {
  return session.device.kind === 'simulator' && isIosFamily(session.device);
}

function resolveRunnerIdleStopMs(env: NodeJS.ProcessEnv = hostEnvironment().env): number {
  const raw = env.AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(Math.floor(parsed), 2 ** 31 - 1);
  }
  return RETAINED_IDLE_STOP_DEFAULT_MS;
}
