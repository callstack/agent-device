import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { admitPrivateRoot, type PrivateRootAdmission } from '@agent-device/host-kit/file';
import { expandUserHomePath, resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { findProjectRoot, isSourceCheckoutProjectRoot } from '@agent-device/host-kit/version';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { type EnvMap } from '@agent-device/kernel/source-value';

import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';
import type { OwnerIdentity } from '@agent-device/host-kit/process';
import type { DaemonServerMode, DaemonTransportPreference } from '@agent-device/kernel/contracts';
export type { DaemonServerMode, DaemonTransportPreference };

export function daemonLocalSocketPath(stateDir: string, pid: number, port: number): string {
  return path.join(stateDir, 'local-' + pid + '-' + port + '.sock');
}

export function readDaemonPort(value: unknown): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 65_535
    ? Number(value)
    : undefined;
}

/**
 * Where a daemon lives and how to reach it, resolved from raw env/arg values. The client and the
 * daemon both read this subset — the client to find or launch a daemon, the daemon to bind one —
 * so it sits at the process root rather than under `packages/daemon/src/`, where a client would have to
 * reach daemon internals to resolve an address. `packages/daemon/src/core/config.ts` adds the request-scoping
 * rules that only the daemon applies on top of this. What a daemon publishes about itself
 * (`capabilities`) and the one request that asks it to leave (`quiesce`) belong here for the same
 * reason: the client addresses a daemon with them and the daemon answers by them.
 */

export type DaemonPaths = {
  baseDir: string;
  infoPath: string;
  lockPath: string;
  logPath: string;
  allocationsDir: string;
  sessionsDir: string;
};

type ResolveDaemonPathsOptions = {
  env?: EnvMap;
  /** Resolves a relative state dir; a relative one without it is refused. */
  cwd?: string;
  projectRoot?: string;
};

export function resolveDaemonPaths(
  stateDir: string | undefined,
  options: ResolveDaemonPathsOptions = {},
): DaemonPaths {
  const baseDir = resolveStateDir(stateDir, options);
  return {
    baseDir,
    infoPath: path.join(baseDir, 'daemon.json'),
    lockPath: path.join(baseDir, 'daemon.lock'),
    logPath: path.join(baseDir, 'daemon.log'),
    allocationsDir: path.join(baseDir, 'allocations'),
    sessionsDir: path.join(baseDir, 'sessions'),
  };
}

function resolveStateDir(raw: string | undefined, options: ResolveDaemonPathsOptions): string {
  const value = (raw ?? '').trim();
  if (!value) {
    return resolveDefaultDaemonStateDir(options);
  }
  // Before expansion, and of the host's own separators only: a POSIX file name may hold `\`.
  if (value.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) {
    throw unsafeStateRoot(value, value, 'parent-step');
  }
  const expanded = expandUserHomePath(value, { env: options.env });
  if (path.isAbsolute(expanded)) return expanded;
  if (options.cwd === undefined) {
    throw new AppError(
      'INVALID_ARGS',
      `State dir "${value}" is relative and no working directory was given.`,
      {
        reason: DAEMON_STATE_ROOT_REASONS.relativeWithoutCwd.reason,
      },
    );
  }
  return resolveUserPath(value, { env: options.env, cwd: options.cwd });
}

const MOVE_STATE_DIR_FIX =
  'Point AGENT_DEVICE_STATE_DIR (or --state-dir) at a real private directory you own, such as "$HOME/.agent-device".';
const DAEMON_STATE_ROOT_REASONS = {
  // The state directory, or a directory above it, is not private to your account; `details.fix`
  // says how to fix it.
  unsafe: { reason: 'daemon_state_root_unsafe' },
  // The state dir is a relative path and the caller gave no working directory to resolve it from.
  relativeWithoutCwd: { reason: 'relative_state_dir_without_cwd' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

/** Why this build refuses to send a request whose delivery the answering daemon cannot promise. */
const DAEMON_CAPABILITY_REFUSAL_REASONS = {
  // The remote daemon reports no script-artifacts capability, so it would record to its own disk.
  scriptArtifactsUnsupported: { reason: 'remote_script_artifacts_unsupported' },
  // The daemon reports no lease-admission capability, so it cannot check a lease no heartbeat checked.
  leaseAdmissionUnsupported: { reason: 'lease_admission_unsupported' },
  // The daemon reports no android-dp-coordinates capability, so the client refuses the dp request
  // before sending it; nothing reached the daemon.
  dpCoordinatesUnsupported: { reason: 'dp_coordinates_unsupported' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

/** What the operator is told, per problem: how the component fails, and what ends it. */
const STATE_ROOT_PROBLEMS = {
  symlink: ['is a symbolic link.', MOVE_STATE_DIR_FIX],
  'foreign-owner': ['is owned by another local user.', MOVE_STATE_DIR_FIX],
  'group-or-other-writable-ancestor': [
    'is writable by group or others, so another account can steer the path.',
    MOVE_STATE_DIR_FIX,
  ],
  'not-private': [
    'is open to accounts besides its owner.',
    'Run `chmod 700 <dir>`, or point AGENT_DEVICE_STATE_DIR at a private directory you own if that is refused.',
  ],
  'not-a-directory': ['is not a directory.', MOVE_STATE_DIR_FIX],
  unavailable: ['could not be checked or created.', MOVE_STATE_DIR_FIX],
  'parent-step': ['steps out of its parent with "..".', 'Name a real path, without a `..` step.'],
  'unsupported-windows-path': [
    'is not a supported Windows path shape.',
    String.raw`Use a drive-absolute path, such as C:\Users\you\.agent-device.`,
  ],
} as const satisfies Record<string, readonly [string, string]>;

type DaemonStateRootProblem = keyof typeof STATE_ROOT_PROBLEMS;

/** Every exposure the walk answers with; `unavailable` is what it could NOT decide. */
const STATE_ROOT_PROBLEM_BY_EXPOSURE: Record<
  Extract<PrivateRootAdmission, { status: 'refused' }>['exposure'],
  DaemonStateRootProblem
> = {
  planted_link: 'symlink',
  link_loop_exceeded: 'symlink',
  foreign_owned: 'foreign-owner',
  not_private: 'not-private',
  not_a_directory: 'not-a-directory',
  entry_appeared: 'not-a-directory',
  world_writable: 'group-or-other-writable-ancestor',
  shared_group_writable: 'group-or-other-writable-ancestor',
  shared_parent: 'group-or-other-writable-ancestor',
  relative_destination: 'unavailable',
  unnamed_entry: 'unavailable',
  unresolvable_parent: 'unavailable',
  unreachable_parent: 'unavailable',
};

/**
 * Admits the daemon's state root: `establish` creates a missing root, `repair` creates nothing, both close a
 * root the umask left open, and a refusal answers `daemon_state_root_unsafe`. Nothing is remembered between
 * calls: an absent root is admitted and can become a planted link before the next one. On Windows only the
 * path shape is judged (#4649, ADR 0016).
 */
export function admitDaemonStateRoot(options: {
  paths: DaemonPaths;
  mode: 'repair' | 'establish';
}): void {
  const { baseDir } = options.paths;
  const repair = options.mode === 'repair';
  if (process.platform === 'win32') {
    // Of `path.win32` whatever the host runs: a local drive-absolute route. Mode bits answer nothing here.
    const route = /^[A-Za-z]:[\\/](.*)$/.exec(path.win32.normalize(baseDir))?.[1];
    if (route === undefined || route.includes(':'))
      throw unsafeStateRoot(baseDir, baseDir, 'unsupported-windows-path');
    if (!repair) fs.mkdirSync(baseDir, { recursive: true });
    return;
  }
  const admitted = admitPrivateRoot({
    rootPath: baseDir,
    mode: options.mode,
    managedDirs: ['sessions', path.join('sessions', 'remote-scripts')],
  });
  if (admitted.status === 'refused')
    throw unsafeStateRoot(
      baseDir,
      admitted.component,
      STATE_ROOT_PROBLEM_BY_EXPOSURE[admitted.exposure],
    );
}

function unsafeStateRoot(
  stateDir: string,
  component: string,
  problem: DaemonStateRootProblem,
): AppError {
  const [cause, step] = STATE_ROOT_PROBLEMS[problem];
  const fix = problem === 'not-private' ? step.replaceAll('<dir>', () => component) : step;
  return new AppError(
    'COMMAND_FAILED',
    `Refusing to use the daemon state directory ${stateDir}: ${component} ${cause}`,
    {
      reason: DAEMON_STATE_ROOT_REASONS.unsafe.reason,
      stateDir,
      component,
      problem,
      fix,
      hint: fix,
    },
  );
}

function resolveDefaultDaemonStateDir(options: ResolveDaemonPathsOptions = {}): string {
  const globalStateDir = path.join(expandUserHomePath('~', { env: options.env }), '.agent-device');
  const projectRoot = options.projectRoot ?? findProjectRoot();
  if (!isSourceCheckoutProjectRoot(projectRoot)) {
    return globalStateDir;
  }
  return path.join(globalStateDir, 'dev', buildSourceCheckoutStateDirName(projectRoot));
}

function buildSourceCheckoutStateDirName(projectRoot: string): string {
  const resolvedRoot = resolveRealPath(projectRoot);
  const slug = path.basename(resolvedRoot).replaceAll(/[^a-zA-Z0-9._-]+/g, '-');
  const hash = crypto.createHash('sha1').update(resolvedRoot).digest('hex').slice(0, 12);
  return `${slug || 'agent-device'}-${hash}`;
}

function resolveRealPath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/** What `daemon.json` holds: no file, a file that cannot be read, text that is not a record, or the record. */
export type DaemonRecordRead =
  | Readonly<{ status: 'absent' | 'unreadable' | 'invalid' }>
  | Readonly<{ status: 'present'; record: Readonly<Record<string, unknown>> }>;

/**
 * The one reader of `daemon.json`; registration, status and the client's connection info are
 * projections of it. Only a path the host reports as gone proves there is no record: a permission
 * error or I/O fault leaves a file whose contents are unknown, which no caller may read as "someone
 * removed it".
 */
export function readDaemonRecord(infoPath: string): DaemonRecordRead {
  let raw: string;
  try {
    raw = fs.readFileSync(infoPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { status: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? { status: 'present', record: parsed as Record<string, unknown> }
      : { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
}

/** The transport a daemon recorded in `daemon.json`; anything else is no recorded transport. */
export function readRecordedDaemonTransport(value: unknown): DaemonServerMode | undefined {
  return value === 'socket' || value === 'http' || value === 'dual' ? value : undefined;
}

export function resolveDaemonServerMode(raw: string | undefined): DaemonServerMode {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'http') return 'http';
  if (normalized === 'dual') return 'dual';
  return 'socket';
}

/**
 * Whether a daemon started in `mode` answers a client that requires `preference`.
 *
 * The two vocabularies name the same two loopback listeners from opposite sides: the mode chooses
 * which listeners the daemon opens (`socket` opens no HTTP listener, `http` opens no socket
 * listener, `dual` opens both), and the preference states which one the client will call. `auto`
 * accepts either listener, so every mode answers it. A pair that does not answer is a configuration
 * no daemon can satisfy, so a client decides it before it starts, replaces, or quiesces one.
 */
export function serverModeAnswersTransport(
  mode: DaemonServerMode,
  preference: DaemonTransportPreference,
): boolean {
  if (preference === 'auto') return true;
  return preference === 'http' ? mode !== 'socket' : mode !== 'http';
}

/**
 * Whether a daemon base URL addresses this machine. A caller on a non-loopback daemon drives devices
 * hosted elsewhere, so it must not read this machine's state to answer a question about them.
 */
export function daemonBaseUrlIsLocal(raw: string | undefined): boolean {
  if (!raw) return true;
  let hostname: string;
  try {
    hostname = new URL(raw).hostname;
  } catch {
    // An unusable base URL is refused when the transport resolves it; treat it as remote here.
    return false;
  }
  return isLoopbackHostname(hostname);
}

export function resolveDaemonTransportPreference(
  raw: string | undefined,
): DaemonTransportPreference {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'auto') return 'auto';
  if (normalized === 'socket') return 'socket';
  if (normalized === 'http') return 'http';
  if (normalized === 'dual') return 'auto';
  return 'auto';
}

/** What a daemon can do beyond the base RPC contract, published in its `daemon.json`. */
// `checked-rpc`: the daemon's HTTP server serves the checked RPC route (ADR 0006). Every daemon that
// serves it also serves `script-artifacts`. `lease-admission`: request admission refuses an inactive or
// unknown lease before dispatch with `dispatched: no`, so a client may skip its lease heartbeat.
// `android-dp-coordinates`: the daemon honors `meta.coordinateUnit: 'dp'` and labels each converted
// response with `coordinates`.
// `session-lease-id`: a request on a leased session must send that lease's id (ADR 0007).
export const DAEMON_CAPABILITIES = [
  'quiesce',
  'script-artifacts',
  'checked-rpc',
  'lease-admission',
  'android-dp-coordinates',
  'session-lease-id',
] as const;
export type DaemonCapability = (typeof DAEMON_CAPABILITIES)[number];

/**
 * Who owns the process a registration names, and so who may end it.
 *
 * - `detached`: the daemon is its own process, which a stop may signal. This is what a record that
 *   predates the field names.
 * - `embedded`: the host that started the runtime owns the process. Nothing in the central
 *   lifecycle signals that PID, not even hung recovery or a forced stop: the host closes the
 *   runtime through its own close. An outside stop refuses a live host without a request or
 *   signal, and may retire the registration after proving the recorded host lifetime exited.
 * - `unknown`: the record states an owner this build does not recognize, so no process may be
 *   signaled on its strength. Signalling on a guess could end a host process, and a value this
 *   build cannot read is exactly the case where the safe answer is to do nothing.
 */
const DAEMON_OWNERSHIPS = ['detached', 'embedded', 'unknown'] as const;
export type DaemonOwnership = (typeof DAEMON_OWNERSHIPS)[number];

/**
 * The ownership a process can state about *itself*: `unknown` is what a reader answers for a record it
 * cannot place, never what a runtime knows about its own process. So a runtime starts as detached or
 * embedded, and the refusal for a record this build cannot read belongs to the code that reads the
 * record — see {@link readDaemonOwnership}.
 */
export type DaemonRuntimeOwnership = Exclude<DaemonOwnership, 'unknown'>;

export type HostedDaemonAttachmentIdentity = Readonly<{ session: string; generation: string }>;

/**
 * The lifetime a lifecycle path has proved the daemon on a state directory is, together with the owner
 * its record stated at that read. Ownership travels inside the observation because a pid only says what
 * is safe to end once its owner is known, and two reads of `daemon.json` can name different pairs.
 */
export type ObservedDaemonIdentity = OwnerIdentity & {
  ownership: DaemonOwnership;
};

/**
 * The ownership a `daemon.json` field records. An absent field is the pre-existing detached daemon —
 * every record written before #3757 states no owner and describes a daemon that is its own process.
 * A field that states something else is `unknown`, and is never folded into `detached`: the two read
 * the same way to a caller that is about to signal a pid, and only one of them is safe to act on.
 */
export function readDaemonOwnership(value: unknown): DaemonOwnership {
  return DAEMON_OWNERSHIPS.includes(value as DaemonOwnership)
    ? (value as DaemonOwnership)
    : value === undefined
      ? 'detached'
      : 'unknown';
}

/** Stop if idle: refuses while the detached daemon holds work. */
export const DAEMON_QUIESCE_COMMAND = 'daemon_quiesce';

/** Why a daemon refuses a lifecycle request: one entry per rule the admission seam enforces. */
export const DAEMON_LIFECYCLE_REASONS = {
  // The daemon still holds work, so it refused to leave; `details` counts that work.
  busy: { reason: 'daemon-busy' },
  // The request names a different daemon instance than the one answering it.
  instanceMismatch: { reason: 'daemon-instance-mismatch' },
  // A live host process owns this daemon and ends it through its own `close()`.
  ownerEmbedded: { reason: 'daemon-owner-embedded' },
  // The daemon has begun to leave, so it refuses every new request; retry against a new daemon.
  shuttingDown: { reason: 'daemon_shutting_down' },
  // Startup failed while this request waited for recovery.
  startupFailed: { reason: 'daemon-startup-failed' },
  // This daemon's own process-identity read did not answer — refused, missing, timed out, or
  // failed — so no lifecycle fence can be verified. `details.identityUnavailable` is present only
  // when the read was refused or the tool missing, and its `reason` tells the two apart.
  identityUnavailable: { reason: 'daemon-identity-unavailable' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

/**
 * Why a reader of `daemon.json` (`daemon stop`, a client replacing its daemon, a replay's cleanup)
 * leaves a registered daemon in place. No daemon answers these: they are verdicts the reader reaches.
 */
export const DAEMON_RETIREMENT_REASONS = {
  /**
   * A runtime always knows whether it owns itself, so an owner this build cannot place is a verdict
   * about a file, and only a reader can reach it.
   */
  // The daemon record states an owner this build cannot prove, so `daemon stop` signaled nothing
  // and a client did not replace that daemon. Stop the process by its own means and remove its
  // daemon.json, or update agent-device if a newer build wrote the record.
  ownerUnrecognized: { reason: 'daemon-owner-unrecognized' },
  // A daemon was asked to retire, by `daemon stop`, by a client replacing it, or by cleanup after a
  // replay, and the retirement could not be confirmed: its ownership, lock, record or cleanup stayed
  // unresolved. `details.retirement` says which; state and diagnostics stay in the state directory.
  retirementUnconfirmed: { reason: 'daemon_retirement_unconfirmed' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

/** The daemon instance a lifecycle request is addressed to; any other instance refuses it. */
export type DaemonLifecycleFence = Readonly<{
  pid: number;
  /** Null when the daemon could not prove its start time, as its `daemon.json` records. */
  processStartTime: string | null;
}>;

/**
 * What a daemon holds, and the census a busy refusal carries so a caller knows what to wait for.
 * A quiesce leaves only when all four counts are zero and it is not still starting up, because before
 * that it has no drain path to run.
 */
export type DaemonLifecycleCensus = Readonly<{
  /** True from process start until the daemon can drain. */
  startingUp: boolean;
  inFlightRequests: number;
  sessions: number;
  repairSessions: number;
  leases: number;
}>;

/**
 * The quiesce request carries its fence in `input`, so a daemon refuses a request addressed to a
 * predecessor that reused its pid.
 */
export function buildDaemonLifecycleRequest(params: {
  token: string;
  fence: DaemonLifecycleFence;
  requestId: string;
}): DaemonWireRequest {
  const { token, fence, requestId } = params;
  return {
    token,
    session: 'default',
    command: DAEMON_QUIESCE_COMMAND,
    positionals: [],
    input: { pid: fence.pid, processStartTime: fence.processStartTime },
    meta: { requestId },
  };
}

export function readDaemonLifecycleFence(input: unknown): DaemonLifecycleFence | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const { pid, processStartTime } = input as Record<string, unknown>;
  if (!Number.isInteger(pid)) return undefined;
  if (processStartTime !== null && typeof processStartTime !== 'string') return undefined;
  return { pid: pid as number, processStartTime };
}

/**
 * Refuses a remote `--save-script` before it is sent to a daemon that cannot deliver session
 * scripts (ADR 0016), because such a daemon records to its own disk and never delivers.
 */
export function assertScriptArtifactsCapability(capabilities: readonly string[] | undefined): void {
  if (capabilities?.includes('script-artifacts')) return;
  throw new AppError('INVALID_ARGS', 'The remote daemon cannot deliver session scripts.', {
    reason: DAEMON_CAPABILITY_REFUSAL_REASONS.scriptArtifactsUnsupported.reason,
    daemonRequestSent: false,
    hint: 'Upgrade the daemon that owns the session. Through a proxy, the upstream daemon must report the script-artifacts capability in its /health response.',
  });
}

/**
 * Refuses, before the send, a `coordinateUnit: 'dp'` request to a daemon that does not report
 * `android-dp-coordinates`: such a daemon ignores the unit and reads the request's points as pixels.
 */
export function assertDpCoordinatesCapability(capabilities: readonly string[] | undefined): void {
  if (capabilities?.includes('android-dp-coordinates')) return;
  throw new AppError('UNSUPPORTED_OPERATION', 'The daemon does not convert coordinates to dp.', {
    reason: DAEMON_CAPABILITY_REFUSAL_REASONS.dpCoordinatesUnsupported.reason,
    daemonRequestSent: false,
    dispatched: 'no',
    hint: 'Upgrade the daemon, or send coordinateUnit native and convert with androidSnapshot.pixelDensity. Through a proxy, the upstream daemon must report android-dp-coordinates in its /health response.',
  });
}

/**
 * The client's own refusal, before the send, of a daemon that does not report `lease-admission`. Only
 * the client builds this class, so a daemon answer that names the same reason is never one.
 */
export class LeaseAdmissionUnsupportedError extends AppError {
  constructor() {
    super('UNSUPPORTED_OPERATION', 'The daemon does not check leases at admission.', {
      reason: DAEMON_CAPABILITY_REFUSAL_REASONS.leaseAdmissionUnsupported.reason,
      daemonRequestSent: false,
      dispatched: 'no',
    });
  }
}

/**
 * Refuses, before the send, a request whose reused lease no heartbeat checked, when the daemon does
 * not report `lease-admission`. Such a daemon need not refuse an inactive lease before dispatch,
 * so the caller checks the lease with a heartbeat and sends again.
 */
export function assertLeaseAdmissionCapability(capabilities: readonly string[] | undefined): void {
  if (!capabilities?.includes('lease-admission')) throw new LeaseAdmissionUnsupportedError();
}

type DaemonHealthIdentity = Readonly<{
  service?: string;
  instanceId?: string;
  capabilities?: readonly DaemonCapability[];
}>;

/**
 * The capabilities of the daemon a remote `/health` answer describes. `lease-admission` counts only
 * when the answer names the instance of every link, the daemon and any proxy in front of it: the
 * instance fences then hold the next request to the daemon that reported it. A link that calls
 * itself a proxy is never that daemon, so a proxy counts only through its upstream link.
 */
export function remoteDaemonCapabilities(
  health: DaemonHealthIdentity & Readonly<{ upstream?: DaemonHealthIdentity }>,
): readonly DaemonCapability[] | undefined {
  const daemon = health.upstream ?? health;
  const namesDaemon = daemon.service !== 'agent-device-proxy';
  if (namesDaemon && health.instanceId && daemon.instanceId) return daemon.capabilities;
  return daemon.capabilities?.filter((capability) => capability !== 'lease-admission');
}

export function readDaemonCapabilities(value: unknown): readonly DaemonCapability[] {
  if (!Array.isArray(value)) return [];
  return DAEMON_CAPABILITIES.filter((capability) => value.includes(capability));
}

export function readDaemonLifecycleCensus(details: unknown): DaemonLifecycleCensus | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const { startingUp, inFlightRequests, sessions, repairSessions, leases } = details as Record<
    string,
    unknown
  >;
  if (startingUp !== undefined && typeof startingUp !== 'boolean') return undefined;
  const counts = [inFlightRequests, sessions, repairSessions, leases];
  if (!counts.every((count) => Number.isSafeInteger(count) && (count as number) >= 0)) {
    return undefined;
  }
  return {
    startingUp: startingUp === true,
    inFlightRequests: inFlightRequests as number,
    sessions: sessions as number,
    repairSessions: repairSessions as number,
    leases: leases as number,
  };
}

/** Directs embedded runtime callers to the host that owns close. */
export function embeddedCloseHint(pid: number | undefined): string {
  return `${pid === undefined ? 'The runtime is owned by its host process.' : `The runtime is owned by host process ${pid}.`} Close it in that process. Recovery with daemon stop or ensureDaemon() for this state directory retires the abandoned registration only when the recorded host lifetime has provably exited.`;
}

/**
 * Directs callers refused by a standing `daemon.reclaim.lock` to the ADR 0030 manual recovery:
 * stop every user of the state directory before removing the guard.
 */
export function reclaimGuardRecoveryHint(stateDir: string): string {
  return `Startup was refused by a standing daemon.reclaim.lock in ${stateDir}. Stop every client and daemon using ${stateDir}, confirm they have exited, then remove daemon.reclaim.lock and retry.`;
}
