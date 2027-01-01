import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  emitDiagnostic,
  publishFileSync,
  acquireProcessLock,
  withProcessLock,
  hasDeviceClaimAuthority,
  isProcessAlive,
  readProcessCommand,
  readProcessStartTime,
  classifyOwnerLiveness,
  leaseOwnerStateDir,
  shellQuote,
  hostEnvironment,
} from './host.ts';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  isHandheldAppleSimulator,
  resolveDeviceAppleOs,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import type { RunnerLogicalLeaseContext } from '@agent-device/contracts/runner-lease-context';
import type { BootFailureReason } from '@agent-device/provision-kit/boot-diagnostics';
import { runnerSimulatorSetPath } from './runner-device-set.ts';
import type { RunnerEndpoint } from './runner-contract.ts';

const RUNNER_LEASE_SCHEMA_VERSION = 1;
const RUNNER_LEASE_LOCK_TIMEOUT_MS = 30_000;
const RUNNER_LEASE_LOCK_POLL_MS = 100;

const RUNNER_OWNER_PID = process.pid;

// Owner identity is resolved lazily: reading the process start time shells out
// through the host port, which is only bound once the client is constructed.
let cachedOwnerStartTime: { value: string | null } | undefined;
export function runnerOwnerStartTime(): string | null {
  cachedOwnerStartTime ??= { value: readProcessStartTime(process.pid) };
  return cachedOwnerStartTime.value;
}

export function runnerOwnerToken(): string {
  return buildRunnerOwnerToken(RUNNER_OWNER_PID, runnerOwnerStartTime());
}

/**
 * A lease on disk can come from any earlier release whose daemon or runner still runs on this host.
 * Each optional field names the release that started writing it and what its absence means. A
 * fallback that exists only for absence goes once releases before that one are no longer supported
 * alongside this one.
 */
export type RunnerLease = {
  schemaVersion: 1;
  deviceId: string;
  ownerToken: string;
  ownerPid: number;
  ownerStartTime: string | null;
  /**
   * The owner's AGENT_DEVICE_STATE_DIR. Absent when the owner had none, and on leases written before
   * v0.17.10; either way the owner is judged by its pid alone.
   */
  ownerStateDir?: string;
  sessionId: string;
  runnerPid: number | null;
  /**
   * Null when the start time could not be read, which also stands for a lease written before
   * v0.20.6. Either way {@link verifyLeaseRunnerPidIdentity} falls back to the command line, so this
   * fallback outlives every release cutoff.
   */
  runnerStartTime: string | null;
  port: number;
  /**
   * The listener token the leased runner was launched with, so an adopter can reach it. Written since
   * v0.21.25; an earlier runner is cleaned up, never adopted ({@link leasedRunnerEndpoint}).
   */
  runnerToken?: string;
  xctestrunPath: string;
  cacheKey?: string;
  jsonPath: string;
  /**
   * Where the leased runner's own output goes. The runner appends to this file for its whole life,
   * including across a daemon handoff, so the daemon that adopts it can point at it (#2681). Written
   * since v0.21.9, so every lease that carries a {@link runnerToken}, and with it every adopted
   * lease, has one.
   */
  runnerLogPath?: string;
  /**
   * The scoped simulator set that holds the leased runner's simulator; absent for the default set.
   * Written since v0.21.16: an earlier scoped-set lease reads as the default set, so adoption refuses
   * it as a set mismatch.
   */
  simulatorSetPath?: string;
  /** Explicit handheld simulator identity. Older leases omit it and skip accessibility repair. */
  simulatorTarget?: RunnerLeaseSimulatorTarget;
  createdAtMs: number;
  /**
   * Set once `close` kept this physical runner. It can still hold the closed app, which only the
   * daemon that kept it resets, so a new daemon stops the runner instead of adopting it.
   */
  keptAfterClose?: true;
  /**
   * The owner arbitrates device ownership through host-global device claims (#1320). Written since
   * v0.21.0; see {@link leaseOwnerHoldsDeviceClaims} for what its absence means.
   */
  deviceClaimProtocol?: 1;
};

/**
 * Whether the lease owner holds the device claim while it wants the device, so a daemon that holds
 * the claim instead may stop and replace its runner. An owner from before v0.21.0 never holds a
 * claim, so claim authority must not preempt it. Delete with support for those releases, and with
 * it {@link RunnerLease.deviceClaimProtocol}.
 */
function leaseOwnerHoldsDeviceClaims(lease: RunnerLease): boolean {
  return lease.deviceClaimProtocol === 1;
}

// Why a foreign lease classifies as stale (reclaimable). The distinction is
// load-bearing: adoption (taking over a still-running runner without killing
// it) is only safe when the owner PROCESS is proven dead - a dir-gone-but-
// alive owner may still hold a live connection to the runner, so it must go
// through the force-stop path (kill runner processes, rebuild) instead.
type RunnerLeaseStaleReason =
  | 'owner-process-dead'
  | 'owner-process-reused'
  | 'owner-state-dir-gone';

type RunnerLeaseState =
  | { type: 'empty' }
  | { type: 'owned'; lease: RunnerLease }
  | { type: 'stale'; lease: RunnerLease; staleReason: RunnerLeaseStaleReason }
  | { type: 'busy'; lease: RunnerLease };

type RunnerLeaseRequiredFields = Pick<
  RunnerLease,
  'createdAtMs' | 'jsonPath' | 'ownerPid' | 'ownerToken' | 'port' | 'sessionId' | 'xctestrunPath'
>;

/** The one runner xcodebuild launch a cleanup may signal: the launch a lease's artifact names. */
export type RunnerXcodebuildCleanupTarget = Readonly<{ deviceId: string; xctestrunPath: string }>;

export type RunnerLeaseSimulatorTarget = Pick<DeviceInfo, 'id' | 'name' | 'simulatorSetPath'> & {
  platform: 'apple';
  kind: 'simulator';
  appleOs: 'ios' | 'ipados';
};

export type RunnerLeaseCleanupAdapter = {
  confirmRunnerTermination(
    pid: number | undefined,
    target: RunnerXcodebuildCleanupTarget,
  ): Promise<boolean>;
  enableIosSimulatorAppAccessibility(device: RunnerLeaseSimulatorTarget): Promise<void>;
  cleanupRunnerProcessTree(pid: number | undefined, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  cleanupRunnerXcodebuildProcesses(target: RunnerXcodebuildCleanupTarget): Promise<void>;
  cleanupTempFile(filePath: string): void;
};

export function buildRunnerLease(params: {
  device: DeviceInfo;
  sessionId: string;
  runnerPid: number | undefined;
  endpoint: RunnerEndpoint;
  xctestrunPath: string;
  cacheKey?: string;
  jsonPath: string;
  runnerLogPath?: string;
}): RunnerLease {
  const runnerLogPath = readOptionalNonEmptyString(params.runnerLogPath);
  const simulatorTarget: RunnerLeaseSimulatorTarget | undefined = isHandheldAppleSimulator(
    params.device,
  )
    ? {
        platform: 'apple',
        kind: 'simulator',
        appleOs: resolveDeviceAppleOs(params.device) === 'ipados' ? 'ipados' : 'ios',
        id: params.device.id,
        name: params.device.name,
        ...optionalSimulatorSetPath(runnerSimulatorSetPath(params.device)),
      }
    : undefined;
  return {
    schemaVersion: RUNNER_LEASE_SCHEMA_VERSION,
    deviceId: params.device.id,
    ownerToken: runnerOwnerToken(),
    ownerPid: RUNNER_OWNER_PID,
    ownerStartTime: runnerOwnerStartTime(),
    ownerStateDir: readCurrentStateDir(),
    sessionId: params.sessionId,
    runnerPid: params.runnerPid ?? null,
    runnerStartTime: params.runnerPid ? readProcessStartTime(params.runnerPid) : null,
    port: params.endpoint.port,
    runnerToken: params.endpoint.token,
    xctestrunPath: params.xctestrunPath,
    cacheKey: params.cacheKey,
    jsonPath: params.jsonPath,
    ...(runnerLogPath ? { runnerLogPath } : {}),
    ...optionalSimulatorSetPath(runnerSimulatorSetPath(params.device)),
    ...(simulatorTarget ? { simulatorTarget } : {}),
    createdAtMs: Date.now(),
    deviceClaimProtocol: 1,
  };
}

/**
 * Runs `task` under the device's runner lease lock. A start holds this lock from its cache decision
 * until its runner lease is published, so a runner tree resolved under it
 * ({@link holdRunnerTreeForLaunch}) stays held until the lock is released, whether the start
 * published its lease or failed.
 */
export async function withRunnerLeaseLock<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
  return await withProcessLock({
    acquire: () =>
      acquireProcessLock({
        lockDirPath: `${resolveRunnerLeasePath(deviceId)}.lock`,
        owner: {
          pid: RUNNER_OWNER_PID,
          startTime: runnerOwnerStartTime(),
          acquiredAtMs: Date.now(),
        },
        timeoutMs: RUNNER_LEASE_LOCK_TIMEOUT_MS,
        pollMs: RUNNER_LEASE_LOCK_POLL_MS,
        description: `iOS runner lease for ${deviceId}`,
      }),
    task: async () => {
      const holds = createPendingRunnerTreeHolds();
      pendingRunnerTreeHolds.set(deviceId, holds);
      try {
        return await task();
      } finally {
        pendingRunnerTreeHolds.delete(deviceId);
        holds.releaseAll();
      }
    },
  });
}

function readRunnerLease(deviceId: string): RunnerLease | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveRunnerLeasePath(deviceId), 'utf8')) as unknown;
    return normalizeRunnerLease(parsed, deviceId);
  } catch {
    return null;
  }
}

// A lease owner counts as gone - and its lease reclaimable as stale - when its
// PID is dead/recycled OR its AGENT_DEVICE_STATE_DIR no longer exists on disk
// (owner-state-dir-gone). The state-dir check covers daemons left running by a
// deleted sandbox/worktree: the process is technically still alive, but nothing
// can ever route a request to it again (its info/lock/session files are gone
// with the directory), so it can never legitimately contend for the runner.
function classifyRunnerLease(lease: RunnerLease | null): RunnerLeaseState {
  if (!lease) return { type: 'empty' };
  if (lease.ownerToken === runnerOwnerToken()) return { type: 'owned', lease };
  const ownerLiveness = classifyOwnerLiveness({
    owner: { pid: lease.ownerPid, startTime: lease.ownerStartTime },
    ...(lease.ownerStateDir ? { stateDir: lease.ownerStateDir } : {}),
  });
  if (ownerLiveness !== 'live' && ownerLiveness !== 'unknown') {
    return { type: 'stale', lease, staleReason: ownerLiveness };
  }
  return { type: 'busy', lease };
}

export async function prepareRunnerLeaseForStartup(
  device: DeviceInfo,
  cleanup: RunnerLeaseCleanupAdapter,
  logicalLeaseContext?: RunnerLogicalLeaseContext,
): Promise<void> {
  const deviceId = device.id;
  const state = classifyRunnerLease(readRunnerLease(deviceId));
  if (state.type === 'empty') return;
  if (state.type === 'busy') {
    if (isSameStateDirRunnerLease(state.lease)) {
      await cleanupLeasedRunnerProcesses(state.lease, 'same-state-dir', cleanup);
      return;
    }
    if (canDeviceClaimReclaimRunner(state.lease, device)) {
      await cleanupLeasedRunnerProcesses(state.lease, 'device-claim-takeover', cleanup);
      return;
    }
    if (canLogicalLeaseReclaimRunner(state.lease, logicalLeaseContext)) {
      await cleanupLeasedRunnerProcesses(state.lease, 'logical-lease-takeover', cleanup);
      return;
    }
    throw new AppError(
      'COMMAND_FAILED',
      logicalLeaseContext
        ? `iOS runner for ${deviceId} is busy after device lease admission`
        : `iOS runner for ${deviceId} is already owned by another agent-device daemon`,
      {
        // Type-checked against the provision-kit row: this package reaches provision-kit only
        // through its host port, so it does not load the table.
        reason: 'IOS_RUNNER_OWNED_BY_OTHER_DAEMON' satisfies BootFailureReason,
        deviceId,
        logicalLeaseContext,
        ownerPid: state.lease.ownerPid,
        ownerStartTime: state.lease.ownerStartTime,
        ownerStateDir: state.lease.ownerStateDir,
        ownerToken: state.lease.ownerToken,
        sessionId: state.lease.sessionId,
        hint: buildBusyRunnerLeaseHint(state.lease, logicalLeaseContext),
      },
    );
  }
  await cleanupLeasedRunnerProcesses(state.lease, state.type, cleanup);
}

function isSameStateDirRunnerLease(lease: RunnerLease): boolean {
  // Same-state reclaim assumes callers sharing AGENT_DEVICE_STATE_DIR are the same logical daemon owner.
  const currentStateDir = readCurrentStateDir();
  if (!currentStateDir || !lease.ownerStateDir) return false;
  return path.resolve(currentStateDir) === path.resolve(lease.ownerStateDir);
}

/**
 * #1320 retained-runner rule: device claims are exclusive per device, so this
 * process holding the claim proves the lease owner released or lost it — a
 * retained warm runner, not an active one. Stop-and-recreate is safe because
 * every owner-side cleanup path no-ops once the lease token changes. The probe
 * receives the full device: claim ownership is canonical family/OS/id, and a
 * bare id could let a same-id claim from another platform family authorize a
 * destructive takeover.
 */
function canDeviceClaimReclaimRunner(lease: RunnerLease, device: DeviceInfo): boolean {
  return (
    leaseOwnerHoldsDeviceClaims(lease) &&
    lease.deviceId === device.id &&
    hasDeviceClaimAuthority(device)
  );
}

function canLogicalLeaseReclaimRunner(
  lease: RunnerLease,
  logicalLeaseContext: RunnerLogicalLeaseContext | undefined,
): boolean {
  if (!logicalLeaseContext || logicalLeaseContext.leaseProvider !== 'proxy') return false;
  if (!logicalLeaseContext.leaseId || !logicalLeaseContext.clientId) return false;
  return logicalLeaseContextMatchesDevice(logicalLeaseContext.deviceKey, lease.deviceId);
}

function logicalLeaseContextMatchesDevice(
  logicalDeviceKey: string | undefined,
  runnerDeviceId: string,
): boolean {
  if (!logicalDeviceKey) return false;
  if (logicalDeviceKey === runnerDeviceId) return true;
  const [, , canonicalDeviceId] = logicalDeviceKey.split(':', 3);
  return canonicalDeviceId === runnerDeviceId;
}

function readCurrentStateDir(): string | undefined {
  const configured = leaseOwnerStateDir();
  if (configured) return configured;
  return hostEnvironment().env.AGENT_DEVICE_STATE_DIR?.trim() || undefined;
}

function buildBusyRunnerLeaseHint(
  lease: RunnerLease,
  logicalLeaseContext?: RunnerLogicalLeaseContext,
): string {
  const owner = buildRunnerOwnerHint(lease);
  const cleanup = buildBusyRunnerLeaseCleanupHint(lease);
  if (logicalLeaseContext) {
    return [
      cleanup,
      owner,
      'The device is busy because another active device lease owns it, or the runner is owned by another daemon/process after lease admission.',
      'Retry after the owning session closes or after the five-minute inactivity lease expires.',
    ].join(' ');
  }
  return [
    cleanup,
    owner,
    'If the runner is still active, wait for it to finish. Do not run prepare ios-runner from another daemon/client to recover this.',
  ].join(' ');
}

function buildRunnerOwnerHint(lease: RunnerLease): string {
  const owner = `Runner owner: PID ${lease.ownerPid}`;
  if (lease.ownerStateDir) return `${owner} with AGENT_DEVICE_STATE_DIR=${lease.ownerStateDir}`;
  return `${owner}.`;
}

function buildBusyRunnerLeaseCleanupHint(lease: RunnerLease): string {
  if (lease.ownerStateDir) {
    return `If it is stuck, stop the owning agent-device daemon for ${formatEnvAssignment('AGENT_DEVICE_STATE_DIR', lease.ownerStateDir)} and retry.`;
  }
  return 'If it is stuck, stop the owning agent-device daemon and retry.';
}

function formatEnvAssignment(name: string, value: string): string {
  return `${name}=${shellQuote(value)}`;
}

// A lease whose owner process is gone but whose runner may still be running:
// the adoption path probes it instead of killing it. Detached leases (graceful
// daemon shutdown rewrote the token) classify as stale too once the owner pid
// dies, so crash-orphans and deliberate handoffs share one recovery path.
// Adoption is strictly PID-dead-gated: an owner whose state dir is gone but
// whose process is still alive may still hold a live connection to the
// runner, so adopting it would create two masters. Those leases are refused
// here and go through prepareRunnerLeaseForStartup's force-stop path (kill
// the leased runner processes, then rebuild) instead.
export type RunnerLeaseAdoptionRefusal =
  | 'lease_owned_by_this_daemon'
  | 'lease_owner_live'
  | 'lease_owner_state_dir_gone';

export type RunnerLeaseAdoptionVerdict =
  | { type: 'adoptable'; lease: RunnerLease }
  | { type: 'absent' }
  | { type: 'refused'; reason: RunnerLeaseAdoptionRefusal; lease: RunnerLease };

/**
 * The leased runner's endpoint, or null for a runner from before v0.21.25, which takes no token.
 * Delete the null case with support for those releases, and make {@link RunnerLease.runnerToken}
 * required.
 */
export function leasedRunnerEndpoint(lease: RunnerLease): RunnerEndpoint | null {
  return lease.runnerToken ? { port: lease.port, token: lease.runnerToken } : null;
}

/** The one classification adoption reads, so a refused lease reports why it was refused. */
export function readRunnerLeaseForAdoption(deviceId: string): RunnerLeaseAdoptionVerdict {
  const state = classifyRunnerLease(readRunnerLease(deviceId));
  switch (state.type) {
    case 'empty':
      return { type: 'absent' };
    case 'owned':
      return { type: 'refused', reason: 'lease_owned_by_this_daemon', lease: state.lease };
    case 'busy':
      return { type: 'refused', reason: 'lease_owner_live', lease: state.lease };
    case 'stale':
      return state.staleReason === 'owner-state-dir-gone'
        ? { type: 'refused', reason: 'lease_owner_state_dir_gone', lease: state.lease }
        : { type: 'adoptable', lease: state.lease };
  }
}

export function readStaleRunnerLease(deviceId: string): RunnerLease | null {
  const verdict = readRunnerLeaseForAdoption(deviceId);
  return verdict.type === 'adoptable' ? verdict.lease : null;
}

// Marks a lease as handed off during graceful shutdown: the token no longer
// matches this daemon, so the shutdown's own lease-cleanup paths skip it, and
// once this process exits the lease classifies as stale for the next adopter.
export function buildDetachedRunnerLease(lease: RunnerLease): RunnerLease {
  return { ...lease, ownerToken: `detached-${lease.ownerToken}` };
}

export async function cleanupOwnedRunnerLease(
  deviceId: string,
  cleanup: RunnerLeaseCleanupAdapter,
): Promise<void> {
  const state = classifyRunnerLease(readRunnerLease(deviceId));
  if (state.type === 'owned') {
    await cleanupLeasedRunnerProcesses(state.lease, 'owned', cleanup);
  }
}

export async function cleanupRunnerLeasesForOwner(
  owner: { pid: number; startTime?: string | null },
  cleanup: RunnerLeaseCleanupAdapter,
): Promise<void> {
  if (!Number.isInteger(owner.pid) || owner.pid <= 0) return;
  const leases = listRunnerLeasesForOwner(owner);
  await Promise.all(
    leases.map(async (lease) => {
      let lockAcquired = false;
      try {
        await withRunnerLeaseLock(lease.deviceId, () => {
          lockAcquired = true;
          return cleanupLeasedRunnerProcesses(lease, 'owned', cleanup);
        });
      } catch (error) {
        if (lockAcquired) throw error;
        // One contended device must not stop the cleanup of the owner's other leases.
        emitDiagnostic({
          level: 'warn',
          phase: 'ios_runner_owner_cleanup_lease_lock_unavailable',
          data: { deviceId: lease.deviceId, error: normalizeError(error) },
        });
      }
    }),
  );
}

/**
 * The owner token of the lease currently on disk for this device, or null when
 * none is readable. Lets disposal recognize that a foreign owner (a device-claim
 * or logical-lease takeover) has replaced the runner it is cleaning up after.
 */
export function currentRunnerLeaseOwnerToken(deviceId: string): string | null {
  return readRunnerLease(deviceId)?.ownerToken ?? null;
}

export function releaseRunnerLease(lease: RunnerLease | undefined): void {
  if (!lease) return;
  removeRunnerLease({
    deviceId: lease.deviceId,
    ownerToken: lease.ownerToken,
    sessionId: lease.sessionId,
  });
}

export function writeRunnerLease(lease: RunnerLease): void {
  const leasePath = resolveRunnerLeasePath(lease.deviceId);
  fs.mkdirSync(path.dirname(leasePath), { recursive: true });
  publishFileSync({
    destination: leasePath,
    contents: JSON.stringify(lease, null, 2),
    // The lease carries the runner's listener token.
    mode: 0o600,
  });
}

function removeRunnerLease(params: {
  deviceId: string;
  ownerToken?: string;
  sessionId?: string;
}): void {
  const lease = readRunnerLease(params.deviceId);
  if (!lease) return;
  if (params.ownerToken && lease.ownerToken !== params.ownerToken) return;
  if (params.sessionId && lease.sessionId !== params.sessionId) return;
  try {
    fs.unlinkSync(resolveRunnerLeasePath(params.deviceId));
  } catch {}
}

function resolveRunnerLeasePath(deviceId: string): string {
  return path.join(resolveRunnerLeaseRoot(), `${sanitizeLeaseFileName(deviceId)}.json`);
}

function resolveRunnerLeaseRoot(): string {
  const override = hostEnvironment().env.AGENT_DEVICE_IOS_RUNNER_LEASE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.agent-device', 'apple-runner', 'leases');
}

function listRunnerLeasesForOwner(owner: {
  pid: number;
  startTime?: string | null;
}): RunnerLease[] {
  return readAllRunnerLeases({ strict: false }).filter(
    (lease) =>
      lease.ownerPid === owner.pid &&
      (owner.startTime === undefined || lease.ownerStartTime === owner.startTime),
  );
}

/**
 * Reads every lease file. Strict reads throw unless the directory and every file could be read, with
 * only ENOENT meaning absent; non-strict reads skip each unreadable file on its own.
 */
function readAllRunnerLeases(options: { strict: boolean }): RunnerLease[] {
  const read = options.strict ? readOptionalSync : readSkippingErrors;
  const root = resolveRunnerLeaseRoot();
  const entries = read(() => fs.readdirSync(root, { withFileTypes: true })) ?? [];
  const leases: RunnerLease[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const contents = read(() => fs.readFileSync(path.join(root, entry.name), 'utf8'));
    const lease = contents === null ? null : parseRunnerLease(contents);
    if (lease) leases.push(lease);
  }
  return leases;
}

function readSkippingErrors<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function readOptionalSync<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

type PendingRunnerTreeRecord = {
  ownerPid: number;
  ownerStartTime: string | null;
  xctestrunPath: string;
};

type PendingRunnerTreeHolds = { hold(xctestrunPath: string): void; releaseAll(): void };

/** The hold scope of each device whose runner lease lock this process holds. */
const pendingRunnerTreeHolds = new Map<string, PendingRunnerTreeHolds>();

/**
 * Holds the runner tree a launch on `deviceId` resolved, from the cache decision (under the key lock)
 * until this process releases the device's runner lease lock; by then the published runner lease has
 * taken over, or the start failed. A crashed owner's hold lapses with its process. Cache cleanup
 * reads holds with the leases ({@link listActiveRunnerLeaseArtifacts}). A resolution outside the
 * lease lock, such as a cache prewarm, launches nothing and holds nothing.
 */
export function holdRunnerTreeForLaunch(deviceId: string, xctestrunPath: string): void {
  pendingRunnerTreeHolds.get(deviceId)?.hold(xctestrunPath);
}

function createPendingRunnerTreeHolds(): PendingRunnerTreeHolds {
  const recordPaths: string[] = [];
  return {
    hold(xctestrunPath) {
      const recordPath = path.join(
        resolvePendingRunnerTreeRoot(),
        `${RUNNER_OWNER_PID}-${crypto.randomUUID()}.json`,
      );
      fs.mkdirSync(path.dirname(recordPath), { recursive: true });
      const record: PendingRunnerTreeRecord = {
        ownerPid: RUNNER_OWNER_PID,
        ownerStartTime: runnerOwnerStartTime(),
        xctestrunPath,
      };
      publishFileSync({ destination: recordPath, contents: JSON.stringify(record), mode: 0o600 });
      recordPaths.push(recordPath);
    },
    releaseAll() {
      for (const recordPath of recordPaths.splice(0)) fs.rmSync(recordPath, { force: true });
    },
  };
}

function resolvePendingRunnerTreeRoot(): string {
  return path.join(resolveRunnerLeaseRoot(), 'pending');
}

/**
 * The `.xctestrun` path and cache key of every lease and pending tree hold that is not proven dead,
 * for cache cleanup. A lease is proven dead only when its owner process is gone (dead or recycled)
 * and its leased runner is absent, gone or recycled; a hold, when its owner process is. An owner whose
 * state directory is gone is still a live process, and a runner whose start time cannot be read is
 * treated as live. Throws when either can not be listed, so a caller never mistakes an unreadable
 * directory for an empty one.
 */
export function listActiveRunnerLeaseArtifacts(): { xctestrunPath: string; cacheKey?: string }[] {
  return [
    ...readAllRunnerLeases({ strict: true })
      .filter((lease) => !isLeaseProvenDead(lease))
      .map(({ xctestrunPath, cacheKey }) => ({ xctestrunPath, cacheKey })),
    ...listLivePendingRunnerTrees().map(({ xctestrunPath }) => ({ xctestrunPath })),
  ];
}

/** Pending holds whose owner is not proven dead. A proven-dead owner's record is removed. */
function listLivePendingRunnerTrees(): PendingRunnerTreeRecord[] {
  const root = resolvePendingRunnerTreeRoot();
  const names = readOptionalSync(() => fs.readdirSync(root)) ?? [];
  return names.flatMap((name) => {
    const recordPath = path.join(root, name);
    const contents = readOptionalSync(() => fs.readFileSync(recordPath, 'utf8'));
    const record = contents === null ? null : parsePendingRunnerTreeRecord(contents);
    if (!record) return [];
    const liveness = classifyOwnerLiveness({
      owner: { pid: record.ownerPid, startTime: record.ownerStartTime },
    });
    if (liveness === 'owner-process-dead' || liveness === 'owner-process-reused') {
      fs.rmSync(recordPath, { force: true });
      return [];
    }
    return [record];
  });
}

function parsePendingRunnerTreeRecord(contents: string): PendingRunnerTreeRecord | null {
  try {
    const raw = JSON.parse(contents) as Partial<PendingRunnerTreeRecord>;
    if (typeof raw.ownerPid !== 'number' || typeof raw.xctestrunPath !== 'string') return null;
    const ownerStartTime = typeof raw.ownerStartTime === 'string' ? raw.ownerStartTime : null;
    return { ownerPid: raw.ownerPid, ownerStartTime, xctestrunPath: raw.xctestrunPath };
  } catch {
    return null;
  }
}

function isLeaseProvenDead(lease: RunnerLease): boolean {
  const state = classifyRunnerLease(lease);
  if (state.type !== 'stale' || state.staleReason === 'owner-state-dir-gone') return false;
  if (lease.runnerPid === null) return true;
  const runner = classifyOwnerLiveness({
    owner: { pid: lease.runnerPid, startTime: lease.runnerStartTime },
  });
  return runner === 'owner-process-dead' || runner === 'owner-process-reused';
}

function parseRunnerLease(contents: string): RunnerLease | null {
  try {
    const parsed = JSON.parse(contents) as Partial<RunnerLease>;
    const deviceId = readNonEmptyString(parsed.deviceId);
    return deviceId ? normalizeRunnerLease(parsed, deviceId) : null;
  } catch {
    return null;
  }
}

function normalizeRunnerLease(value: unknown, deviceId: string): RunnerLease | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Partial<RunnerLease>;
  if (raw.schemaVersion !== RUNNER_LEASE_SCHEMA_VERSION) return null;
  if (raw.deviceId !== deviceId) return null;
  const fields = readRunnerLeaseRequiredFields(raw);
  if (!fields) return null;
  return {
    schemaVersion: RUNNER_LEASE_SCHEMA_VERSION,
    deviceId,
    ...fields,
    ownerStartTime: readOptionalString(raw.ownerStartTime),
    ownerStateDir: readOptionalString(raw.ownerStateDir) ?? undefined,
    runnerPid: readPositiveInteger(raw.runnerPid),
    runnerStartTime: readOptionalString(raw.runnerStartTime),
    runnerLogPath: readOptionalNonEmptyString(raw.runnerLogPath),
    runnerToken: readOptionalNonEmptyString(raw.runnerToken),
    cacheKey: readOptionalNonEmptyString(raw.cacheKey),
    ...optionalSimulatorSetPath(raw.simulatorSetPath),
    simulatorTarget: readSimulatorTarget(raw.simulatorTarget, deviceId),
    ...(raw.keptAfterClose === true ? { keptAfterClose: true as const } : {}),
    ...(raw.deviceClaimProtocol === 1 ? { deviceClaimProtocol: 1 as const } : {}),
  };
}

function readSimulatorTarget(
  value: unknown,
  deviceId: string,
): RunnerLeaseSimulatorTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Partial<RunnerLeaseSimulatorTarget>;
  const name = readNonEmptyString(raw.name);
  if (
    raw.platform !== 'apple' ||
    raw.kind !== 'simulator' ||
    (raw.appleOs !== 'ios' && raw.appleOs !== 'ipados') ||
    raw.id !== deviceId ||
    !name
  )
    return undefined;
  if (raw.simulatorSetPath !== undefined && !readNonEmptyString(raw.simulatorSetPath))
    return undefined;
  return {
    platform: 'apple',
    kind: 'simulator',
    appleOs: raw.appleOs,
    id: deviceId,
    name,
    ...optionalSimulatorSetPath(raw.simulatorSetPath),
  };
}

function readRunnerLeaseRequiredFields(
  raw: Partial<RunnerLease>,
): RunnerLeaseRequiredFields | null {
  const fields = {
    ownerToken: readNonEmptyString(raw.ownerToken),
    ownerPid: readPositiveInteger(raw.ownerPid),
    sessionId: readNonEmptyString(raw.sessionId),
    port: readPositiveInteger(raw.port),
    xctestrunPath: readNonEmptyString(raw.xctestrunPath),
    jsonPath: readNonEmptyString(raw.jsonPath),
    createdAtMs: readFiniteNumber(raw.createdAtMs),
  };
  if (Object.values(fields).some((field) => field === null)) return null;
  return fields as RunnerLeaseRequiredFields;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  return readNonEmptyString(value) ?? undefined;
}

function optionalSimulatorSetPath(value: unknown): Pick<RunnerLease, 'simulatorSetPath'> {
  const simulatorSetPath = readNonEmptyString(value);
  return simulatorSetPath ? { simulatorSetPath } : {};
}

function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function cleanupLeasedRunnerProcesses(
  lease: RunnerLease,
  reason: 'owned' | 'stale' | 'same-state-dir' | 'logical-lease-takeover' | 'device-claim-takeover',
  cleanup: RunnerLeaseCleanupAdapter,
): Promise<void> {
  emitDiagnostic({
    level: reason === 'owned' ? 'debug' : 'warn',
    phase: 'ios_runner_lease_cleanup',
    data: {
      deviceId: lease.deviceId,
      ownerPid: lease.ownerPid,
      ownerStateDir: lease.ownerStateDir,
      ownerToken: lease.ownerToken,
      runnerPid: lease.runnerPid,
      sessionId: lease.sessionId,
      reason,
    },
  });
  if (currentRunnerLeaseOwnerToken(lease.deviceId) !== lease.ownerToken) return;
  await cleanup.cleanupRunnerProcessTree(resolveVerifiedLeaseRunnerPid(lease), 'SIGTERM');
  await cleanup.cleanupRunnerXcodebuildProcesses({
    deviceId: lease.deviceId,
    xctestrunPath: lease.xctestrunPath,
  });
  await cleanup.cleanupRunnerProcessTree(resolveVerifiedLeaseRunnerPid(lease), 'SIGKILL');
  if (lease.simulatorTarget) {
    const simulator = lease.simulatorTarget;
    await repairSimulatorAccessibilityAfterRunnerExit({
      deviceId: lease.deviceId,
      // Resolved again here: the pid read before the signals may belong to another process now.
      confirmTermination: () =>
        cleanup.confirmRunnerTermination(resolveVerifiedLeaseRunnerPid(lease), {
          deviceId: lease.deviceId,
          xctestrunPath: lease.xctestrunPath,
        }),
      prepare: () => cleanup.enableIosSimulatorAppAccessibility(simulator),
    });
  }
  cleanup.cleanupTempFile(lease.xctestrunPath);
  cleanup.cleanupTempFile(lease.jsonPath);
  releaseRunnerLease(lease);
}

/**
 * A lease file can outlive its runner by days (SIGKILLed daemon), and pids are
 * recycled — killing `lease.runnerPid` raw would signal whatever process now
 * holds that pid, including its whole process group (#1596). Only return the
 * pid when the live process is provably still the leased runner. Callers must
 * resolve immediately before each signal and never reuse a resolved pid across
 * an await: the runner usually dies on SIGTERM, and its pid can be recycled
 * while the awaited xcodebuild sweep runs before the SIGKILL escalation. The
 * pattern-based xcodebuild pkill in the cleanup adapter is unaffected and
 * still collects genuinely stray runner processes.
 */
/**
 * Whether a live pid is provably still the leased runner. The one place this contract is written, so
 * the pid a caller is willing to signal and the pid adoption is willing to take over cannot drift
 * apart (#2681).
 */
export function isLeaseRunnerProcessIntact(lease: RunnerLease, runnerPid: number): boolean {
  return isProcessAlive(runnerPid) && verifyLeaseRunnerPidIdentity(lease, runnerPid);
}

/**
 * XCTest teardown leaves the simulator with app accessibility off, so apps launched afterwards
 * expose an empty tree. Turns it back on once the runner is confirmed gone; a failure only warns.
 */
export async function repairSimulatorAccessibilityAfterRunnerExit(params: {
  deviceId: string;
  confirmTermination: () => Promise<boolean>;
  prepare: () => Promise<void>;
}): Promise<void> {
  try {
    if (await params.confirmTermination()) {
      await params.prepare();
      return;
    }
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_accessibility_repair_skipped',
      data: { deviceId: params.deviceId, reason: 'runner-termination-unconfirmed' },
    });
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_accessibility_repair_failed',
      data: { deviceId: params.deviceId, error: normalizeError(error) },
    });
  }
}

function resolveVerifiedLeaseRunnerPid(lease: RunnerLease): number | undefined {
  const pid = lease.runnerPid ?? undefined;
  if (!pid || !isProcessAlive(pid)) return undefined;
  if (verifyLeaseRunnerPidIdentity(lease, pid)) return pid;
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_runner_lease_recycled_pid_skipped',
    data: {
      deviceId: lease.deviceId,
      runnerPid: pid,
      runnerStartTime: lease.runnerStartTime,
      sessionId: lease.sessionId,
    },
  });
  return undefined;
}

/**
 * Is the live process holding `pid` provably still the runner this lease
 * recorded? Matching recorded start time, or — when the lease has none — a
 * command line that looks like the runner's xcodebuild. Shared with adoption: an unverified pid must never be adopted,
 * because adoption re-stamps the lease with the live pid's start time and
 * would launder a recycled pid into a strongly-verified lease that disposal
 * later kills (#1596).
 */
export function verifyLeaseRunnerPidIdentity(lease: RunnerLease, pid: number): boolean {
  return lease.runnerStartTime
    ? readProcessStartTime(pid) === lease.runnerStartTime
    : isRunnerXcodebuildCommand(readProcessCommand(pid));
}

function isRunnerXcodebuildCommand(command: string | null): boolean {
  return !!command && command.includes('xcodebuild') && command.includes('AgentDeviceRunner');
}

function buildRunnerOwnerToken(pid: number, startTime: string | null): string {
  const hash = crypto.createHash('sha256');
  hash.update(String(pid));
  hash.update('\0');
  hash.update(startTime ?? 'unknown-start');
  return `owner-${pid}-${hash.digest('hex').slice(0, 8)}`;
}

function sanitizeLeaseFileName(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9._-]/g, '-') || 'unknown-device';
}
