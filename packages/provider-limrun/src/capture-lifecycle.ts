import type {
  LimrunLeaseOwner,
  LimrunOwnerCapture,
  LimrunOwnerTunnel,
  LimrunRuntimeSession,
  LimrunTunnelRequest,
  LimrunTunnelStart,
} from './lease-ownership.ts';
import type { LimrunHarCapture, NetworkCapture, SettledNetworkCapture } from './network-har.ts';
import type { OutputReservation, ProducerOutputs } from '@agent-device/contracts/device';
import { awaitLimrunWithinBudget } from './lifecycle-budget.ts';
import { errorMessage } from '@agent-device/kernel/errors';
import { egressHostsChangedRefused, egressWithCaptureRefused } from './egress-hosts.ts';

/**
 * How long a read or a teardown waits for a destination tunnel that is still being opened. The SDK gives this
 * handshake fifteen seconds of its own; the extra five seconds is this runtime's margin over it. Exported
 * because the disposal that joins a capture end must give it more than this: `end` waits the handshake inside
 * its own call, and a join shorter than it would report a stalled-but-in-budget handshake as a refused record.
 */
export const CAPTURE_OPEN_BUDGET_MS = 20_000;

/** Released captures stay listable; the oldest settled records are forgotten past this count. */
const SETTLED_NETWORK_CAPTURE_LIMIT = 32;

export type LimrunCaptureHost = Readonly<{
  /** The live session of an owner, and nothing once a teardown has taken the lease. */
  liveSessionOf(owner: LimrunLeaseOwner): LimrunRuntimeSession | undefined;
  /** The leases this runtime holds, which is what the record limit spares from forgetting. */
  heldOwners(): Iterable<LimrunLeaseOwner>;
}>;

/**
 * What one lease's network capture or egress route goes through: starting it, ending it, and answering what
 * `artifacts` can say about it. An egress route keeps no record, so `artifacts` lists nothing for it. The
 * owner is where a capture lives, including a start whose destination tunnel is still being opened, so the
 * allocation that started one, a release that took the lease over, and an artifacts read all look at the
 * same thing and none of them can end up owning a tunnel nobody can close.
 */
export class LimrunCaptureLifecycle {
  /** The capture records this lifecycle settled, which outlive their lease so `artifacts` can still name them. */
  private readonly settled = new Map<string, SettledNetworkCapture>();
  /** The ends in flight, so a read that races a teardown answers with the record it comes to. */
  private readonly ending = new Map<string, Promise<SettledNetworkCapture | undefined>>();
  private readonly host: LimrunCaptureHost;

  constructor(host: LimrunCaptureHost) {
    this.host = host;
  }

  /**
   * Starts this lease's capture, or joins the start its owner is already running. The owner records that start
   * before anything is awaited, so a repeat allocation cannot open a second destination tunnel whose
   * `already_active` refusal would be reported over the capture that is working, and a teardown that takes the
   * lease meanwhile finds a tunnel that is not there yet and ends it where it lands.
   *
   * An instance has one destination tunnel. A lease whose tunnel carries, or is opening for, the other kind or
   * other egress hosts is refused before anything is joined, and a lease whose tunnel carries this one keeps it.
   */
  async start(owner: LimrunLeaseOwner, request: LimrunTunnelRequest): Promise<LimrunTunnelStart> {
    const held = owner.capture;
    const carried = carriedRequest(held);
    if (carried !== undefined) refuseOtherTunnel(carried, request);
    if (held?.phase === 'capturing' || held?.phase === 'routing') return { tunnel: held };
    if (held?.phase === 'starting') {
      // Joining another allocation's destination tunnel is waited for within the budget a read or a teardown
      // gives that same handshake, and its outcome changes nothing here: the start keeps its own owner to
      // publish to, and this lease's teardown is the route that ends whatever tunnel it opens. So a handshake
      // that stops answering costs this caller its wait, and nothing else.
      const joined = await awaitLimrunWithinBudget(held.opening, CAPTURE_OPEN_BUDGET_MS);
      return joined.ok ? joined.value : { tunnel: undefined };
    }
    // An egress route writes nothing. The daemon holds each lease's HAR, so a capture without its output port
    // has nowhere to put one.
    const open =
      request.kind === 'egress'
        ? (client: LimrunRuntimeSession['client']) => openEgressRoute(client, request.hosts)
        : request.outputs
          ? openCaptureTo(request.outputs, request.hostList)
          : undefined;
    if (!open) {
      owner.capture = { phase: 'unavailable', reason: 'outputs-unavailable' };
      return { tunnel: owner.capture };
    }
    // Only a live lease can capture: a release or a shutdown that took this owner is not a caller a new
    // destination tunnel could be handed to, and nothing here would own it afterwards.
    const session = this.host.liveSessionOf(owner);
    if (!session) return { tunnel: undefined };
    const { promise: opening, resolve: reportOpened } = Promise.withResolvers<LimrunTunnelStart>();
    owner.capture = { phase: 'starting', request, opening };
    // Started after the publication above, and nothing between the two lets a second start through. A start
    // that could not be attempted at all is reported the same way, so nothing waits on a tunnel that is never
    // coming, and the outcome is published before the waiting allocation is answered.
    const publish = (started: LimrunTunnelStart): void => {
      // A teardown took the capture over, and what this tunnel came to is that teardown's to end: nothing
      // here hands a destination tunnel to a lease that is on its way out.
      const current = owner.capture;
      if (current !== undefined && current.phase === 'starting' && current.opening === opening) {
        owner.capture = started.tunnel;
      }
      reportOpened(started);
    };
    const started = await open(session.client);
    publish(started);
    return started;
  }

  /**
   * Takes this owner's capture off it and ends it, keeping the record it came to so `artifacts` can still
   * answer for the HAR after the lease is gone. Whatever its phase, the capture leaves the owner here: this is
   * the disposal route, and the one route that owns a tunnel whose open had not answered yet.
   */
  async end(owner: LimrunLeaseOwner): Promise<SettledNetworkCapture | undefined> {
    const leaseId = owner.lease.leaseId;
    const state = owner.capture;
    if (state === undefined) return await (this.ending.get(leaseId) ?? this.settled.get(leaseId));
    owner.capture = undefined;
    const end = this.endState(leaseId, state);
    this.ending.set(leaseId, end);
    try {
      return await end;
    } finally {
      this.ending.delete(leaseId);
    }
  }

  private async endState(
    leaseId: string,
    state: LimrunOwnerCapture,
  ): Promise<SettledNetworkCapture | undefined> {
    if (state.phase !== 'starting') return await endCapture(leaseId, state, this.record);
    const opened = await awaitLimrunWithinBudget(state.opening, CAPTURE_OPEN_BUDGET_MS);
    if (opened.ok) {
      const { tunnel } = opened.value;
      return tunnel === undefined
        ? this.settled.get(leaseId)
        : await endCapture(leaseId, tunnel, this.record);
    }
    // The teardown stops waiting here, so a tunnel that opens later is closed and publishes nothing. Nobody
    // is left above this continuation: what a capture cannot close is kept on its record. An egress route
    // keeps no record.
    const discarded = state.opening.then(async (late) => await discardTunnel(late.tunnel));
    if (state.request.kind === 'egress') return this.settled.get(leaseId);
    const abandoned: SettledNetworkCapture = {
      phase: 'unavailable',
      reason: 'tunnel-start-failed',
      message: 'the tunnel did not open before the lease ended',
    };
    void discarded.then((closeFailure) => {
      if (closeFailure !== undefined) this.record(leaseId, { ...abandoned, closeFailure });
    });
    return this.record(leaseId, abandoned);
  }

  /**
   * What `artifacts` answers for one lease: its capture written now while the lease is held, and the record a
   * release settled after the lease is gone. Nothing means that the lease is still settling its capture, or
   * that this lifecycle keeps no record of it.
   */
  async list(
    leaseId: string,
    held: LimrunOwnerCapture | undefined,
  ): Promise<SettledNetworkCapture | undefined> {
    if (held === undefined) return await (this.ending.get(leaseId) ?? this.settled.get(leaseId));
    if (held.phase === 'routing') return undefined;
    if (held.phase !== 'starting') {
      const { snapshotCapture } = await import('./network-har.ts');
      return await snapshotCapture(held);
    }
    // A capture whose tunnel is still being opened has no traffic to report yet, and this read is not the
    // route that owns that tunnel: its release is. Waiting the open budget here would hold an `artifacts`
    // request for a handshake whose outcome this read cannot act on, so the read answers now with whatever
    // record this lease already has and lets the release write the rest.
    return this.settled.get(leaseId);
  }

  /** Keeps one released capture's record, forgetting the oldest once the record limit is passed. */
  private readonly record = (
    leaseId: string,
    capture: SettledNetworkCapture,
  ): SettledNetworkCapture => {
    // Re-insertion keeps the records in settle order, so the oldest released one is the first to go.
    this.settled.delete(leaseId);
    this.settled.set(leaseId, capture);
    this.forgetRecordsOverLimit();
    return capture;
  };

  /**
   * Forgets the oldest released capture once every record this lifecycle can answer for passes the limit. A
   * lease whose owner still holds a capture keeps its own record: the limit counts those captures, so the very
   * same test spares them, and a record of any other lease is the oldest thing here to throw away.
   */
  private forgetRecordsOverLimit(): void {
    const held = this.heldCaptures();
    while (this.settled.size + held.size > SETTLED_NETWORK_CAPTURE_LIMIT) {
      const released = [...this.settled.keys()].find((leaseId) => !held.has(leaseId));
      if (released === undefined) return;
      this.settled.delete(released);
    }
  }

  /**
   * The leases whose owners still hold a capture: counted by the record limit and spared by it, one test both.
   * An egress route, live or opening, keeps no record, so it is not counted.
   */
  private heldCaptures(): Set<string> {
    const leaseIds = new Set<string>();
    for (const owner of this.host.heldOwners()) {
      if (carriedRequest(owner.capture)?.kind !== 'egress' && owner.capture !== undefined) {
        leaseIds.add(owner.lease.leaseId);
      }
    }
    return leaseIds;
  }
}

/** What a lease's tunnel carries or is opening for, when it has one: settled records carry nothing. */
function carriedRequest(held: LimrunOwnerCapture | undefined): LimrunTunnelRequest | undefined {
  if (held?.phase === 'starting') return held.request;
  if (held?.phase === 'routing') return { kind: 'egress', hosts: held.selectors };
  if (held?.phase === 'capturing') {
    return { kind: 'capture', hostList: undefined, outputs: undefined };
  }
  return undefined;
}

/** Refuses a request the lease's one tunnel cannot also carry: the other kind, or other egress hosts. */
function refuseOtherTunnel(carried: LimrunTunnelRequest, request: LimrunTunnelRequest): void {
  if (carried.kind !== request.kind) throw egressWithCaptureRefused();
  if (carried.kind === 'egress' && request.kind === 'egress') {
    const listed = new Set(request.hosts);
    const same =
      carried.hosts.length === listed.size && carried.hosts.every((host) => listed.has(host));
    if (!same) throw egressHostsChangedRefused();
  }
}

/**
 * Opens one egress route's destination tunnel. A route that could not open leaves the owner nothing and
 * answers why, because no record of it is kept.
 */
async function openEgressRoute(
  client: LimrunRuntimeSession['client'],
  hosts: readonly string[],
): Promise<LimrunTunnelStart> {
  try {
    const { startLimrunEgressRoute } = await import('./network-egress.ts');
    const result = await startLimrunEgressRoute(client, hosts);
    return result.ok
      ? { tunnel: result.route }
      : { tunnel: undefined, refused: { reason: result.reason, message: result.message } };
  } catch (error) {
    return {
      tunnel: undefined,
      refused: { reason: 'tunnel-start-failed', message: errorMessage(error) },
    };
  }
}

/**
 * Reserves the daemon output the HAR is written to and then opens the destination tunnel, or says why it could
 * not. The reservation comes first, so a daemon that refuses it leaves no open tunnel behind.
 */
async function openCapture(
  client: LimrunRuntimeSession['client'],
  outputs: ProducerOutputs,
  hosts: readonly string[],
): Promise<NetworkCapture> {
  const { LIMRUN_HAR_FILE_NAME, startLimrunHarCapture } = await import('./network-har.ts');
  let output: OutputReservation;
  try {
    output = outputs.reserve('network-har', LIMRUN_HAR_FILE_NAME);
  } catch (error) {
    return { phase: 'unavailable', reason: 'outputs-unavailable', message: errorMessage(error) };
  }
  const result = await startLimrunHarCapture(client, hosts.length > 0 ? hosts : undefined);
  if (result.ok) return { phase: 'capturing', output, capture: result.capture };
  await output.discard().catch(() => undefined);
  return { phase: 'unavailable', reason: result.reason, message: result.message };
}

/** One capture's start on an instance, whose every failure is its `unavailable` record. */
function openCaptureTo(
  outputs: ProducerOutputs,
  hostList: unknown,
): (client: LimrunRuntimeSession['client']) => Promise<LimrunTunnelStart> {
  return async (client) => {
    try {
      return { tunnel: await openCapture(client, outputs, hostsToCapture(hostList)) };
    } catch (error) {
      return {
        tunnel: {
          phase: 'unavailable',
          reason: 'tunnel-start-failed',
          message: errorMessage(error),
        },
      };
    }
  };
}

/** Closes a tunnel nobody uses any more and drops a capture's output. Answers with a close failure. */
async function discardTunnel(tunnel: LimrunOwnerTunnel | undefined): Promise<string | undefined> {
  if (tunnel?.phase === 'routing') return closeTunnel(tunnel);
  if (tunnel?.phase !== 'capturing') return undefined;
  await tunnel.output.discard().catch(() => undefined);
  return closeTunnel(tunnel.capture);
}

function closeTunnel(tunnel: Pick<LimrunHarCapture, 'close'>): string | undefined {
  try {
    tunnel.close();
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * Ends one capture: writes its HAR, closes its tunnel, and keeps the record listable. The record is written
 * before the tunnel is closed, because its failure counts are read from the capture that is about to go. An
 * egress route is only closed: it has no HAR and no record.
 */
async function endCapture(
  leaseId: string,
  capture: LimrunOwnerTunnel,
  record: (leaseId: string, capture: SettledNetworkCapture) => SettledNetworkCapture,
): Promise<SettledNetworkCapture | undefined> {
  if (capture.phase === 'routing') {
    capture.close();
    return undefined;
  }
  const { finalizeCapture } = await import('./network-har.ts');
  const written = await finalizeCapture(capture).then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
  const closeFailure = capture.phase === 'capturing' ? closeTunnel(capture.capture) : undefined;
  if (!written.ok) {
    if (closeFailure === undefined) throw written.error;
    throw new Error(`${errorMessage(written.error)}; Capture close failed: ${closeFailure}`, {
      cause: written.error,
    });
  }
  const settled = written.value;
  return record(leaseId, closeFailure === undefined ? settled : { ...settled, closeFailure });
}

function hostsToCapture(hostList: unknown): string[] {
  return typeof hostList === 'string'
    ? hostList
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean)
    : [];
}
