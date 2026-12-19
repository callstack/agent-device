import type { AndroidEmulatorLaunchIdentity } from '@agent-device/contracts/device-readiness-runtime';
import {
  resolveLifetimeAppLogDir,
  resolveLifetimeAppLogPath,
  resolveLifetimeAppLogPidPath,
  resolveLifetimeAppLogRoot,
  resolveSessionDir,
} from '@agent-device/daemon-contracts/session-artifact-paths';
import { DAEMON_LIFECYCLE_REASONS } from '@agent-device/daemon-contracts/daemon-resolution';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isRequestCanceled, throwIfRequestCanceled } from '@agent-device/host-kit/request';
import type { DaemonRequest } from './daemon-request.ts';
import {
  LEASE_ADMISSION_REASONS,
  assertRequestHoldsSessionLease,
  assertRequestPresentsLease,
  sessionLeaseOf,
} from './lease-context.ts';
import {
  devicesOverlap,
  deviceIdentity,
  sameDeviceIdentity,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type {
  CloseBootOwnership,
  SessionMetroRoutes,
  SessionRef,
  SessionRuntimeHints,
  SessionState,
} from './session-state.ts';
import type { SessionLifetimeRef } from './session-lifetime-ref.ts';
import { recordActionEntry, type RecordActionEntry } from './session-action-recorder.ts';
import { expireRefFrame } from './ref-frame.ts';
import { isSafeSessionSegment, safeSessionName } from '@agent-device/host-kit/session-paths';
import {
  readRepairTombstoneFile,
  clearRepairTombstoneFile,
  resolveRepairTombstonePath,
  type RepairSessionTombstone,
} from '@agent-device/daemon-contracts/session-repair-tombstone';
import {
  readIdleSessionTombstoneFile,
  resolveIdleSessionTombstonePath,
  type IdleSessionTombstone,
} from './session-idle-tombstone.ts';
import { NO_SCRIPT_PUBLICATION, isRepairCommittable } from './session-script-publication-state.ts';
import {
  effectiveWriteForce,
  remoteScriptDelivery,
  remoteScriptVersionDelivery,
} from './session-script-publication-capability.ts';
import {
  isUncommittedRepairSession,
  repairSessionSourcePath,
} from './session-replay-transaction.ts';
import {
  SessionScriptWriter,
  type SessionScriptWriteOptions,
  type SessionScriptWriteResult,
} from './session-script-writer.ts';
import { successText } from '@agent-device/kernel/success-text';
import {
  appendActionEvent,
  appendSessionEvent,
  buildRequestFinishedEvent,
  buildRequestStartedEvent,
  flushSessionEventLogWrites,
  readSessionEventLog,
  removeSessionEventLog,
  resolveSessionEventLogPath,
  type BoundJournal,
  type SessionEventLogInput,
  type SessionEventLogPage,
} from '@agent-device/session-journal/session-event-log';

const SESSION_STORE_REASONS = {
  // Another live session already holds this session address.
  addressOccupied: { reason: 'session_address_occupied' },
  // The session the command ran in ended first; open a new session before retrying.
  lifetimeEnded: { reason: 'session_lifetime_ended' },
} as const satisfies ReasonTable<'sessions'>;

const REPAIR_TOMBSTONE_TTL_MS = 60 * 60_000;
type SessionEntry = SessionRef['lifetime'] & { current: SessionState };
type EventPageOptions = Parameters<typeof readSessionEventLog>[1];
type SessionUpdate = Partial<Omit<SessionState, 'lease'>>;
type SessionPatch = SessionUpdate | ((current: SessionState) => SessionUpdate);
export type RetainedExecutionHost = Readonly<{
  address: string;
  device: SessionState['device'];
  lease: NonNullable<SessionState['lease']>;
}>;

// `appId` is the app an open applied the hints to; it stays absent until an open applies them.
export type StoredRuntimeHints = Readonly<{
  hints: SessionRuntimeHints;
  appId?: string;
  metroReverse?: false;
}>;

export class SessionStore {
  private readonly pendingMetroCleanup = new Set<SessionMetroRoutes>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly journalRemovals = new Map<SessionRef['lifetime'], Promise<void>>();
  private readonly retainedExecutionHosts = new Map<string, RetainedExecutionHost>();
  private acceptingSessions = true;
  private readonly committedSuiteRecordings = new Set<string>();
  private readonly runtimeHints = new Map<string, StoredRuntimeHints>();
  private readonly sessionsDir: string;
  private readonly scriptWriter: SessionScriptWriter;

  /**
   * Records a suite recording whose completion a live stop or a session teardown committed. A
   * replay or a recovery never records one, so only the committing caller lets the suite archive
   * publish the recording.
   */
  noteSuiteRecordingCommitted(token: string): void {
    this.committedSuiteRecordings.add(token);
  }

  hasSuiteRecordingCommit(token: string): boolean {
    return this.committedSuiteRecordings.has(token);
  }

  consumeSuiteRecordingCommit(token: string): void {
    this.committedSuiteRecordings.delete(token);
  }

  /**
   * The runtime host this store's sessions live on. Script targets are recorded relative to its
   * working directory, and the event-log cap is read from its environment; neither is ever taken
   * from the process this module happens to run inside (#3753).
   */
  readonly host: HostEnvironment;

  constructor(sessionsDir: string, host: HostEnvironment) {
    this.sessionsDir = sessionsDir;
    this.host = host;
    this.scriptWriter = new SessionScriptWriter(sessionsDir, host.cwd);
  }

  /**
   * Returns the live record. Field owners may mutate it through their transitions;
   * record rebuilds use a lifetime-checked update. R7 enforces field ownership.
   */
  get(name: string): SessionState | undefined {
    return this.sessions.get(name)?.current;
  }

  deferMetroCleanup(route: SessionMetroRoutes): void {
    this.pendingMetroCleanup.add(route);
  }

  async retryMetroCleanup(deviceId?: string): Promise<void> {
    const outcomes = await Promise.allSettled(
      [...this.pendingMetroCleanup].map(async (route) => {
        if (deviceId !== undefined && route.deviceId !== deviceId) return;
        await route.close();
        this.pendingMetroCleanup.delete(route);
      }),
    );
    const failures = outcomes
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length)
      throw new AggregateError(failures, 'Failed to release deferred Metro routes');
  }

  closeAdmission(): void {
    this.acceptingSessions = false;
  }

  assertAdmissionOpen(address: string): void {
    if (!this.acceptingSessions) {
      throw new AppError('COMMAND_FAILED', 'Daemon is shutting down', {
        reason: DAEMON_LIFECYCLE_REASONS.shuttingDown.reason,
        session: address,
      });
    }
  }

  assertPublishable(address: string): void {
    this.assertAdmissionOpen(address);
    if (this.sessions.has(address)) {
      throw new AppError('COMMAND_FAILED', 'Session address is already occupied', {
        reason: SESSION_STORE_REASONS.addressOccupied.reason,
        session: address,
      });
    }
  }

  publish(address: string, session: SessionState, journalId = randomUUID()): SessionRef {
    this.assertPublishable(address);
    const entry = { current: session, journalId };
    this.sessions.set(address, entry);
    for (const retained of this.retainedExecutionHosts.values()) {
      if (devicesOverlap(retained.device.id, session.device.id)) {
        this.releaseRetainedExecutionHost(retained);
      }
    }
    this.clearIdleExpiryTombstone(address);
    return this.captureRef(address, entry);
  }

  resolveCurrent(ref: SessionLifetimeRef): SessionState | undefined {
    const entry = this.sessions.get(ref.address);
    return entry === ref.lifetime ? entry.current : undefined;
  }

  /**
   * #5129: the live session's own device-claim ownership, resolved fresh on every call so a
   * decision never rests on a captured snapshot.
   */
  resolveClaimOwnership(ref: SessionLifetimeRef): SessionState['deviceClaim'] {
    return this.resolveCurrent(ref)?.deviceClaim;
  }

  /** #5129: the live session's admitted lease, resolved fresh on every call. */
  resolveSessionLease(ref: SessionLifetimeRef): SessionState['lease'] {
    return this.resolveCurrent(ref)?.lease;
  }

  /** #5129: the live session's current device, resolved fresh on every call. */
  resolveSessionDevice(ref: SessionLifetimeRef): DeviceInfo | undefined {
    return this.resolveCurrent(ref)?.device;
  }

  /**
   * The session that stands between this open and `deviceId`: the exact-device holder unless it
   * is the caller's own session or a verified `exemptSession` (#5129), in which case any other
   * overlapping holder still conflicts. The exemption covers the parent alone, not a second holder.
   */
  findDeviceConflictHolder(
    deviceId: string,
    sessionName: string | undefined,
    exemptSession?: string,
  ): SessionRef | undefined {
    const inUse = this.findByDevice(deviceId);
    if (!inUse) return undefined;
    if (inUse.address !== sessionName && inUse.address !== exemptSession) return inUse;
    if (exemptSession === undefined) return undefined;
    for (const ref of this.listRefs()) {
      if (ref.address === sessionName || ref.address === exemptSession) continue;
      if (devicesOverlap(ref.session.device.id, deviceId)) return ref;
    }
    return undefined;
  }

  refresh(ref: SessionRef): SessionRef {
    const entry = this.sessions.get(ref.address);
    return entry === ref.lifetime ? this.captureRef(ref.address, entry) : ref;
  }

  requireCurrent(ref: SessionRef): SessionState {
    const session = this.resolveCurrent(ref);
    if (!session) {
      throw new AppError('COMMAND_FAILED', 'Session lifetime has ended', {
        reason: SESSION_STORE_REASONS.lifetimeEnded.reason,
        session: ref.address,
        hint: 'Open a new session before retrying the command.',
      });
    }
    return session;
  }

  /** Patch callbacks are synchronous and must not call back into the store. */
  update(ref: SessionRef, patch: SessionPatch): SessionState {
    const current = this.requireCurrent(ref);
    const entry = this.sessions.get(ref.address)!;
    const changes = typeof patch === 'function' ? patch(current) : patch;
    const next = { ...current, ...changes, lease: current.lease };
    entry.current = next;
    return next;
  }

  retire(ref: SessionRef, options: { retainExecutionHost?: boolean } = {}): boolean {
    const session = this.resolveCurrent(ref);
    if (!session) return false;
    if (session.metroForward?.releases.size) this.deferMetroCleanup(session.metroForward);
    if (options.retainExecutionHost && session.lease) {
      this.retainedExecutionHosts.set(session.device.id, {
        address: ref.address,
        device: session.device,
        lease: { ...session.lease },
      });
    }
    this.runtimeHints.delete(ref.address);
    removeEmptySessionDirectory(resolveLifetimeAppLogDir(this.sessionsDir, ref.lifetime.journalId));
    removeEmptySessionDirectory(resolveLifetimeAppLogRoot(this.sessionsDir));
    if (isSafeSessionSegment(ref.address)) {
      removeEmptySessionDirectory(this.resolveSessionDir(ref.address));
      removeEmptySessionDirectory(this.sessionsDir);
    }
    this.sessions.delete(ref.address);
    this.removeRetiredJournal(ref);
    return true;
  }

  listRetainedExecutionHosts(leaseId: string): RetainedExecutionHost[] {
    return Array.from(this.retainedExecutionHosts.values()).filter(
      (host) => host.lease.leaseId === leaseId,
    );
  }

  ownsRetainedExecutionHost(host: RetainedExecutionHost): boolean {
    return this.retainedExecutionHosts.get(host.device.id) === host;
  }

  releaseRetainedExecutionHost(host: RetainedExecutionHost): boolean {
    if (!this.ownsRetainedExecutionHost(host)) return false;
    return this.retainedExecutionHosts.delete(host.device.id);
  }

  private captureRef(address: string, entry: SessionEntry): SessionRef {
    return Object.freeze({ address, session: entry.current, lifetime: entry });
  }

  *values(): IterableIterator<SessionState> {
    for (const entry of this.sessions.values()) yield entry.current;
  }

  toArray(): SessionState[] {
    return Array.from(this.values());
  }

  /**
   * {@link SessionStore.get}, but returning the session WITH the address it answers to. The store
   * is the only owner of that mapping, so a caller that needs both never recomputes the key or
   * falls back to `SessionState.name` (#2031/#1394).
   */
  lookup(address: string): SessionRef | undefined {
    const entry = this.sessions.get(address);
    return entry ? this.captureRef(address, entry) : undefined;
  }

  /**
   * The session currently bound to `deviceId` or to a device that overlaps it (a host and its app
   * devices), with its address, or `undefined` if none is.
   */
  findByDevice(deviceId: string): SessionRef | undefined {
    for (const [address, entry] of this.sessions) {
      if (devicesOverlap(entry.current.device.id, deviceId)) return this.captureRef(address, entry);
    }
    return undefined;
  }

  /** Every live session with its address, for surfaces that must report what `--session` accepts. */
  listRefs(): SessionRef[] {
    return Array.from(this.sessions, ([address, entry]) => this.captureRef(address, entry));
  }

  leasedSessionRefs(leaseId: string): SessionRef[] {
    return this.listRefs().filter((ref) => ref.session.lease?.leaseId === leaseId);
  }

  getRuntimeHints(name: string): StoredRuntimeHints | undefined {
    return this.runtimeHints.get(name);
  }

  setRuntimeHints(
    address: string,
    hints: SessionRuntimeHints | undefined,
    appId?: string,
    metroReverse?: boolean,
  ): void {
    if (hints)
      this.runtimeHints.set(address, {
        hints,
        appId,
        ...(metroReverse === false ? { metroReverse: false } : {}),
      });
    else this.runtimeHints.delete(address);
  }

  bindRuntimeHints(address: string, appId: string): void {
    const stored = this.runtimeHints.get(address);
    if (stored && stored.appId !== appId) this.setRuntimeHints(address, stored.hints, appId);
  }

  clearRuntimeHints(ref: SessionRef): boolean {
    this.requireCurrent(ref);
    return this.runtimeHints.delete(ref.address);
  }

  recordAction(ref: SessionRef, entry: RecordActionEntry): void {
    const action = recordActionEntry(this.requireCurrent(ref), entry, this.host.cwd);
    if (action) {
      appendActionEvent(this.resolveEventLogPath(ref), ref.address, action, this.host.env);
    }
  }

  recordEvent(ref: SessionRef, event: SessionEventLogInput): void {
    if (!this.resolveCurrent(ref)) return;
    appendSessionEvent(this.resolveEventLogPath(ref), ref.address, event, this.host.env);
  }

  readEvents(ref: SessionRef, options?: EventPageOptions): SessionEventLogPage {
    return readSessionEventLog(this.resolveEventLogPath(ref), options);
  }

  async flushEvents(ref?: SessionRef): Promise<void> {
    const removals = ref ? [this.journalRemovals.get(ref.lifetime)] : this.journalRemovals.values();
    await Promise.all([
      flushSessionEventLogWrites(ref ? this.resolveEventLogPath(ref) : undefined),
      ...removals,
    ]);
  }

  async flushJournalRemovals(): Promise<void> {
    await Promise.all(this.journalRemovals.values());
  }

  private removeRetiredJournal(ref: SessionRef): void {
    const eventLogPath = this.resolveEventLogPath(ref);
    const removal = removeSessionEventLog(eventLogPath)
      .then(() => {
        if (this.sessions.size === 0) removeEmptySessionDirectory(this.journalRoot());
      })
      .catch((error: NodeJS.ErrnoException) => {
        emitDiagnostic({
          level: 'warn',
          phase: 'session_event_log_cleanup_failed',
          data: { path: eventLogPath, code: error.code },
        });
      })
      .finally(() => this.journalRemovals.delete(ref.lifetime));
    this.journalRemovals.set(ref.lifetime, removal);
  }

  writeSessionLog(ref: SessionRef, options?: SessionScriptWriteOptions): SessionScriptWriteResult {
    const session = this.requireCurrent(ref);
    const result = this.scriptWriter.write(session, options);
    if (result.written) {
      emitDiagnostic({
        level: 'info',
        phase: 'session_script_written',
        data: { session: session.name, path: result.path },
      });
    }
    return result;
  }

  writeRemoteScriptVersion(ref: SessionRef): SessionScriptWriteResult {
    return this.scriptWriter.write(this.requireCurrent(ref));
  }

  /**
   * ADR 0012 decision 6, R7 + commit semantics (C2/C5a, BLOCKER 2/3): the
   * teardown finalize step for a session (idle-reap or daemon shutdown).
   *
   * BLOCKER 3: unlike the explicit `close --save-script` path
   * (`session-lifecycle/internal/session-close-script.ts`), teardown never runs `close`'s
   * handler — but the source plan's terminal `close` was already skipped-while-armed (Fix 3),
   * so a COMPLETE transaction's auto-commit here must record the same
   * synthetic finalize `close` first, or the auto-committed healed `.ad`
   * would be missing its own terminal `close` (not self-contained, unlike an
   * explicit close's commit).
   *
   * `writeSessionLog` commits the healed `.ad` iff the repair transaction
   * COMPLETED (auto-commit on completion, even without an explicit `close`)
   * and otherwise publishes nothing.
   *
   * BLOCKER 2: a COMPLETE transaction's commit can still FAIL here (no-clobber
   * refusal, bare-`@ref`, or a filesystem error) — that failure must not be
   * lost behind a generic "reaped before it was finalized" tombstone, since
   * daemon teardown deletes the session right after this call, discarding the
   * only in-memory record of what happened. Preserve it in a distinct
   * commit-failure tombstone instead, so the agent's next command surfaces
   * the real cause (`REPAIR_COMMIT_FAILED`) rather than a misleading expiry.
   * A repair-armed session torn down WITHOUT ever completing still leaves the
   * ordinary bounded `REPAIR_SESSION_EXPIRED` tombstone. A no-op for ordinary
   * (non-repair) sessions beyond the existing `writeSessionLog`.
   */
  finalizeRepairTeardown(ref: SessionRef): void {
    const session = this.resolveCurrent(ref);
    if (!session) return;
    // The remote caller already holds the latest version; a daemon-side teardown file would be orphaned.
    if (remoteScriptDelivery(session)) return;
    this.recordRepairFinalizeCloseIfCommitting(ref);
    // #1258: no live request here (idle-reap/daemon-shutdown teardown), so
    // the only source of `force` is whatever was persisted on the session at
    // arm time.
    const result = this.writeSessionLog(ref, {
      force: effectiveWriteForce(session, undefined),
    });
    // An ordinary recording's write failure has no caller to report to here: the writer already
    // emitted `session_script_write_failed`, and the teardown must still retire the session.
    if (isUncommittedRepairSession(session)) {
      if (!result.written && result.error) {
        this.writeRepairTombstone(ref, REPAIR_TOMBSTONE_TTL_MS, {
          code: String(result.error.code),
          message: result.error.message,
        });
      } else {
        this.writeRepairTombstone(ref);
      }
    }
  }

  /**
   * BLOCKER 3: mirrors the explicit close script's finalize-`close` recording
   * (`session-lifecycle/internal/session-close-script.ts`) for the auto-commit path, which never
   * routes through `close`'s handler. Only recorded when this teardown is actually
   * about to attempt a commit (COMPLETE, not yet COMMITTED) — an aborted
   * (incomplete) transaction's write is a no-op regardless, so there is
   * nothing to make self-contained.
   */
  private recordRepairFinalizeCloseIfCommitting(ref: SessionRef): void {
    const session = this.requireCurrent(ref);
    const state = session.scriptPublication ?? NO_SCRIPT_PUBLICATION;
    if (!isRepairCommittable(state)) return;
    this.recordAction(ref, {
      command: 'close',
      positionals: [],
      flags: {},
      result: { session: session.name, ...successText(`Closed: ${session.name}`) },
    });
  }

  /**
   * ADR 0012 decision 6, R7 (C5a, BLOCKER 2): drops a bounded tombstone for a
   * repair-armed session reaped/torn down before it committed, so a later
   * command targeting the same session key surfaces `REPAIR_SESSION_EXPIRED`
   * with a re-run hint instead of a bare `SESSION_NOT_FOUND`. When
   * `commitFailure` is supplied (a COMPLETE transaction's commit attempt
   * FAILED, rather than the transaction never completing), it is preserved on
   * the tombstone so the router can surface `REPAIR_COMMIT_FAILED` with the
   * real cause instead. Best effort — a tombstone-write failure never blocks
   * teardown.
   */
  writeRepairTombstone(
    ref: SessionRef,
    ttlMs = REPAIR_TOMBSTONE_TTL_MS,
    commitFailure?: { code: string; message: string },
  ): void {
    const session = this.resolveCurrent(ref);
    if (!session) return;
    try {
      const dir = this.resolveSessionDir(ref.address);
      fs.mkdirSync(dir, { recursive: true });
      const tombstone: RepairSessionTombstone = {
        owner: ref.address,
        reapedAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
        ...(repairSessionSourcePath(session)
          ? { sourcePath: repairSessionSourcePath(session) }
          : {}),
        ...(commitFailure ? { commitFailure } : {}),
      };
      fs.writeFileSync(this.repairTombstonePath(ref.address), `${JSON.stringify(tombstone)}\n`);
    } catch (error) {
      emitDiagnostic({
        level: 'warn',
        phase: 'repair_tombstone_write_failed',
        data: {
          session: ref.address,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /** Returns a non-expired repair tombstone for `sessionName`, or `undefined`. */
  readRepairTombstone(sessionName: string): RepairSessionTombstone | undefined {
    return readRepairTombstoneFile(this.repairTombstonePath(sessionName), sessionName);
  }

  /** ADR 0012 R7 (C5a): a fresh `replay --save-script` on this key clears the tombstone. */
  clearRepairTombstone(sessionName: string): void {
    clearRepairTombstoneFile(this.repairTombstonePath(sessionName), sessionName);
  }

  /**
   * #2833: records the instant a command that attaches to this session finished, which is the moving
   * signal the opt-in inactivity deadline for a claim-holding session is measured from. The store
   * owns the field, so the request path reports the event without becoming a `SessionState` writer.
   * Callers hold the session's execution lock, which is what makes one plain assignment enough.
   *
   * An unknown address is ignored rather than fatal: the common one is an `open` whose session was
   * never built, and its own `createdAt` already starts that session's deadline clock.
   */
  noteSessionActivity(address: string, atMs: number = Date.now()): void {
    const session = this.get(address);
    if (!session) return;
    session.lastActivityAtMs = atMs;
  }

  /**
   * Keep boot ownership and its launch identity together for the same device identity. A `none`
   * write — a re-open that proved nothing — keeps the recorded disproval: it establishes no ownership
   * of its own, and a session that disproved a boot is still the same promise to report keeping that
   * device running, whether this re-open then succeeds or fails partway.
   */
  updateOpenDevice(
    ref: SessionRef,
    device: DeviceInfo,
    bootOwnership: CloseBootOwnership,
    androidLaunchIdentity?: AndroidEmulatorLaunchIdentity,
    metro?: { replace: SessionMetroRoutes | undefined },
  ): void {
    const current = this.requireCurrent(ref);
    const retainsBoot = sameDeviceIdentity(deviceIdentity(current.device), deviceIdentity(device));
    const provesBoot = bootOwnership === 'proved' || bootOwnership === 'inferred';
    const ownsBoot = provesBoot || (retainsBoot && current.bootedByOpen === true);
    this.update(ref, {
      device,
      // Provisional opens keep the previous route until the new launch commits.
      metroForward: metro ? metro.replace : current.metroForward,
      androidLaunchIdentity: provesBoot
        ? androidLaunchIdentity
        : retainsBoot
          ? current.androidLaunchIdentity
          : undefined,
      bootedByOpen: ownsBoot ? true : undefined,
      // #4791: the reason rides the ownership it refused. A write that owns a stop — including a
      // re-open that disproves its OWN boot while an earlier open of this same device proved one and
      // #4162 keeps it — reports nothing, because close stops on the preserved proof.
      bootOwnerUnverified: ownsBoot
        ? undefined
        : bootOwnership === 'disproved'
          ? true
          : retainsBoot
            ? current.bootOwnerUnverified
            : undefined,
    });
  }

  /**
   * Marks a session kept after unconfirmed close effects or a relaunch that failed or was canceled
   * after dispatch, so daemon idle reap no longer waits on it. A successful reopen clears the mark;
   * otherwise it lasts until `retire` removes the session.
   */
  markCloseEffectsUnconfirmed(ref: SessionRef): void {
    this.update(ref, { closeEffectsUnconfirmed: true });
  }

  /** A successful reopen clears unconfirmed close or relaunch effects. */
  clearCloseEffectsUnconfirmed(ref: SessionRef): void {
    delete this.requireCurrent(ref).closeEffectsUnconfirmed;
  }

  /**
   * #2833: drops the bounded marker an idle-expired session leaves, so the next command on that key
   * learns why its session is gone instead of being told to run `open`. Best effort — the expiry
   * already happened, and a marker that cannot be written must not undo it.
   */
  writeIdleExpiryTombstone(sessionName: string, tombstone: IdleSessionTombstone): void {
    try {
      fs.mkdirSync(this.resolveSessionDir(sessionName), { recursive: true });
      fs.writeFileSync(
        resolveIdleSessionTombstonePath(this.resolveSessionDir(sessionName)),
        `${JSON.stringify(tombstone)}\n`,
      );
    } catch (error) {
      emitDiagnostic({
        level: 'warn',
        phase: 'idle_expiry_tombstone_write_failed',
        data: {
          session: sessionName,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /**
   * #2833: the non-expired idle-expiry marker this exact session key left when it was expired, or
   * `undefined`. Total by design: a name that cannot address a session directory has no marker rather
   * than the `INVALID_ARGS` `resolveSessionDir` would raise, because this read runs on an error path
   * where a throw would replace the caller's own failure with an internal one.
   *
   * The recorded owner has to be the key being asked about, not merely a session that shares its
   * directory. A session name becomes a directory through `safeSessionName`, which is a many-to-one
   * encoding — the same one every other session artifact shares, and one no marker may quietly fork
   * from — so two distinct keys can land in one directory. Answering for either of them with the
   * other's expiry would report the wrong window and, worse, the wrong device as the one this caller
   * just lost. Absent rather than borrowed is the safe answer.
   */
  readIdleExpiryTombstone(sessionName: string): IdleSessionTombstone | undefined {
    if (!isSafeSessionSegment(sessionName)) return undefined;
    const tombstone = readIdleSessionTombstoneFile(
      resolveIdleSessionTombstonePath(this.resolveSessionDir(sessionName)),
    );
    return tombstone?.owner === sessionName ? tombstone : undefined;
  }

  /**
   * #2833: a fresh `open` on this key clears the idle-expiry marker, so a later `SESSION_NOT_FOUND`
   * for a DIFFERENT removal of this session (an explicit `close`, a lease expiry) can't borrow the
   * old expiry's explanation. Best effort, like the write.
   */
  clearIdleExpiryTombstone(sessionName: string): void {
    try {
      fs.rmSync(resolveIdleSessionTombstonePath(this.resolveSessionDir(sessionName)), {
        force: true,
      });
    } catch (error) {
      emitDiagnostic({
        level: 'warn',
        phase: 'idle_expiry_tombstone_clear_failed',
        data: {
          session: sessionName,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private repairTombstonePath(sessionName: string): string {
    return resolveRepairTombstonePath(this.resolveSessionDir(sessionName));
  }

  defaultTracePath(session: SessionState): string {
    const safeName = safeSessionName(session.name);
    const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    return path.join(this.sessionsDir, `${safeName}-${timestamp}.trace.log`);
  }

  resolveSessionDir(sessionName: string): string {
    return resolveSessionDir(this.sessionsDir, sessionName);
  }

  // Daemon state dir (parent of the `sessions/` dir), matching daemonPaths.baseDir. Called via
  // sessionStore.resolveDaemonStateDir() in session-lifecycle/internal/session-open.ts and
  // session-lifecycle/internal/session-close.ts.
  resolveDaemonStateDir(): string {
    return path.dirname(this.sessionsDir);
  }

  ensureSessionDir(sessionName: string): string {
    const sessionDir = this.resolveSessionDir(sessionName);
    fs.mkdirSync(sessionDir, { recursive: true });
    return sessionDir;
  }

  /** Path to session-lifetime-scoped app log file, isolated from reused or colliding names. */
  resolveAppLogPath(ref: SessionRef): string {
    return resolveLifetimeAppLogPath(this.sessionsDir, ref.lifetime.journalId);
  }

  resolveAppLogPidPath(ref: SessionRef): string {
    return resolveLifetimeAppLogPidPath(this.sessionsDir, ref.lifetime.journalId);
  }

  resolveEventLogPath(ref: SessionRef): string {
    return resolveSessionEventLogPath(path.join(this.journalRoot(), ref.lifetime.journalId));
  }

  private journalRoot(): string {
    return path.join(this.resolveDaemonStateDir(), 'session-journals');
  }
}

function removeEmptySessionDirectory(directory: string): void {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') return;
    emitDiagnostic({
      level: 'warn',
      phase: 'session_empty_directory_cleanup_failed',
      data: { directory, code },
    });
  }
}

const sessionAuthority: unique symbol = Symbol();
const openAuthority: unique symbol = Symbol();
const mutationAuthority: unique symbol = Symbol();

export type AuthorizedSession = Readonly<{
  [sessionAuthority]: true;
  current(): SessionRef | undefined;
  journal: BoundJournal;
  writeScriptVersion(): ReturnType<SessionStore['writeRemoteScriptVersion']>;
}>;

export type AuthorizedOpenSlot = Readonly<{
  [openAuthority]: true;
  lifetimeId: string;
  assertPublishable(): void;
  canPersist(): boolean;
  publish(draft: Omit<SessionState, 'lease'>): AuthorizedSession;
}>;

export type WithSessionExecutionLock = <T>(
  address: string,
  task: (holdDevice: (deviceId: string) => Promise<void>) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

/**
 * What a command may learn about the session it acts on: the neutral facts its guards, runtime
 * inputs and refusal wording need. The mutable session record stays behind this projection, so a
 * converted caller can neither read nor write a session field it did not declare.
 */
export type SessionTargetContext = Readonly<{
  /** Public session name, for refusal wording only. */
  name: string;
  device: DeviceInfo;
  appBundleId?: string;
  traceLogPath?: string;
}>;

/**
 * The session effects of one admitted lifetime, handed to a mutating command by the dispatcher: the
 * target context it reads before it acts, the ADR 0014 ref-frame expiry at its device side-effect
 * seam, and its recorded action. They are constructed behind a private brand, so a route the
 * dispatcher did not admit holds none of them, and every operation re-checks its own lifetime when
 * used. An operation of an ended lifetime resolves only that lifetime and never the address again, so
 * a stale capability can neither observe nor change a replacement session.
 */
export type AuthorizedMutation = Readonly<{
  [mutationAuthority]: true;
  /** The admitted facts, refusing with the ended lifetime's own typed reason. */
  requireTargetContext(): SessionTargetContext;
  /** Expires the admitted lifetime's ref frame, refusing with that lifetime's own typed reason. */
  expireRefFrame(): void;
  /** Records the action against the admitted lifetime; a no-op once that lifetime has ended. */
  recordAction(entry: RecordActionEntry): void;
}>;

export class SessionCoordinator {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  pin(req: DaemonRequest, address: string): SessionRef | undefined {
    const ref = this.#store.lookup(address);
    assertRequestHoldsSessionLease(req, ref?.session);
    return ref;
  }

  authorize(req: DaemonRequest, ref: SessionRef, active: () => boolean): AuthorizedSession {
    const session = this.#store.requireCurrent(ref);
    assertRequestHoldsSessionLease(req, session);
    return this.bind(ref, () => active() && !isRequestCanceled(req.meta?.requestId));
  }

  /**
   * Hands the admitted request the session effects a mutating command owns: the target context it
   * reads, the ref-frame expiry at its side-effect seam, and its recorded action. The brand is
   * constructed here only, so nothing outside the dispatcher can forge one, and every operation
   * checks the admitted lifetime again when used. An ended lifetime refuses with its own typed
   * reason and never resolves the address again, so a stale capability cannot reach a successor.
   */
  mutate(req: DaemonRequest, ref: SessionRef, active: () => boolean): AuthorizedMutation {
    const session = this.#store.requireCurrent(ref);
    assertRequestHoldsSessionLease(req, session);
    const admitted = () => active() && !isRequestCanceled(req.meta?.requestId);
    return {
      [mutationAuthority]: true,
      requireTargetContext: () => {
        // Revocation is checked before the read, and the store owns the refusal: an ended lifetime
        // reports its own typed reason, exactly as the direct read this operation replaced did.
        if (!admitted()) throw createRequestCanceledError();
        const current = this.#store.requireCurrent(ref);
        return Object.freeze({
          name: current.name,
          device: current.device,
          ...(current.appBundleId === undefined ? {} : { appBundleId: current.appBundleId }),
          ...(current.trace?.outPath === undefined ? {} : { traceLogPath: current.trace.outPath }),
        });
      },
      expireRefFrame: () => {
        if (!admitted()) throw createRequestCanceledError();
        expireRefFrame(this.#store.requireCurrent(ref));
      },
      recordAction: (entry) => {
        if (!this.#store.resolveCurrent(ref)) return;
        this.#store.recordAction(ref, entry);
      },
    };
  }

  observeDevice(
    req: DaemonRequest,
    device: DeviceInfo,
    active: () => boolean,
    admit: (session: SessionState | undefined) => void,
  ): NonNullable<NonNullable<DaemonRequest['internal']>['snapshotObservation']> {
    const ref = this.#store.findByDevice(device.id);
    const authority = ref ? this.authorize(req, ref, active) : undefined;
    admit(ref?.session);
    const assertCurrent = () => {
      throwIfRequestCanceled(req.meta?.requestId);
      if (active() && (authority === undefined || authority.current() !== undefined)) return;
      throw createRequestCanceledError();
    };
    assertCurrent();
    const ownership = ref?.session.deviceClaim;
    const claimCoverage = ref && ownership ? { session: ref.address, ownership } : undefined;
    return { device, assertCurrent, claimCoverage };
  }

  reserve(req: DaemonRequest, address: string): AuthorizedOpenSlot {
    const admitted = req.internal?.admittedLease;
    const lease = admitted && sessionLeaseOf(admitted);
    const lifetimeId = randomUUID();
    let published = false;
    const active = () => req.internal?.sessionAuthorityActive?.() !== false;
    const assertPublishable = () => {
      if (published) throw new TypeError('Session slot has already published');
      this.#store.assertPublishable(address);
      if (!active()) throw createRequestCanceledError();
    };
    assertPublishable();
    return {
      [openAuthority]: true,
      lifetimeId,
      assertPublishable,
      canPersist: () => !published && !this.#store.get(address),
      publish: (draft) => {
        assertPublishable();
        throwIfRequestCanceled(req.meta?.requestId);
        const ref = this.#store.publish(address, { ...draft, lease }, lifetimeId);
        published = true;
        req.internal?.onLifetimePublished?.(address, ref.lifetime);
        const authority = this.bind(ref, () => active() && !isRequestCanceled(req.meta?.requestId));
        req.internal?.onJournalPublished?.(authority.journal);
        req.internal?.onSessionPublished?.(remoteScriptVersionDelivery(undefined, authority));
        return authority;
      },
    };
  }

  private bind(ref: SessionRef, active: () => boolean): AuthorizedSession {
    const current = () =>
      active() && this.#store.resolveCurrent(ref) ? this.#store.refresh(ref) : undefined;
    const requireActive = () => {
      if (!active()) throw createRequestCanceledError();
      this.#store.requireCurrent(ref);
    };
    return {
      [sessionAuthority]: true,
      current,
      journal: {
        read: async (options) => {
          requireActive();
          await this.#store.flushEvents(ref);
          requireActive();
          return this.#store.readEvents(ref, options);
        },
        beginRequest: (req, startedAtMs) => {
          requireActive();
          this.#store.recordEvent(ref, {
            ...buildRequestStartedEvent({ req }),
            ts: new Date(startedAtMs).toISOString(),
          });
          return (finishedReq, response) =>
            this.#store.recordEvent(
              ref,
              buildRequestFinishedEvent({
                req: finishedReq,
                response,
                durationMs: Math.max(0, Date.now() - startedAtMs),
              }),
            );
        },
      },
      writeScriptVersion: () => {
        if (!current()) throw createRequestCanceledError();
        return this.#store.writeRemoteScriptVersion(ref);
      },
    };
  }
}

export function assertSameOpenOwner(req: DaemonRequest, session: SessionState): void {
  if (session.lease) return assertRequestPresentsLease(req, session.lease);
  if (!req.internal?.admittedLease) return;
  throw new AppError('UNAUTHORIZED', 'Close the session before opening it under another lease.', {
    reason: LEASE_ADMISSION_REASONS.sessionMismatch.reason,
    field: 'leaseId',
  });
}

export type SessionOpenRequest = DaemonRequest & {
  internal?: { openSlot?: AuthorizedOpenSlot; verifiedLocalMetro?: true };
};

export function requireSessionOpenSlot(req: SessionOpenRequest): AuthorizedOpenSlot {
  const slot = req.internal?.openSlot;
  if (!slot) throw new TypeError('Session creation requires an open slot');
  return slot;
}

export function assertSessionAuthorityActive(req: DaemonRequest): void {
  throwIfRequestCanceled(req.meta?.requestId);
  if (req.internal?.sessionAuthorityActive?.() === false) throw createRequestCanceledError();
}
