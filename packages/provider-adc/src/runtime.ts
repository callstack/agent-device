import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DeviceLease,
  LeaseLifecycleContext,
  ProviderDeviceRuntime,
} from '@agent-device/contracts/device';
import type { ProviderAndroidHost } from 'agent-device/plugins/device-host';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  providerRuntimeOwner,
  providerRuntimeInstance,
} from '@agent-device/contracts/platform-runtime';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { createAdbProvider, type Reverses } from './adb.ts';
import type { AndroidClipboardShellSupport } from '@agent-device/contracts/android-clipboard-support';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import { matchesPlatformSelector, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createProviderLeaseTable,
  type ProviderLeaseStartControl,
} from '@agent-device/provision-kit/provider-lease-table';
import { adcClient, type Attach, type Credentials } from './client.ts';
import { connectionClosed, type preparePrivateServer } from './private-server.ts';
import { prepareAdb } from './tunnel.ts';
import { formFactor } from './target.ts';

type Direct = { kind: 'direct'; client: ReturnType<typeof adcClient>; submitted: Set<string> };
type Attached = { kind: 'attached'; access: Attach; owner?: string };
export type LeaseTunnel = Pick<ReturnType<typeof preparePrivateServer>, 'closed' | 'close'> &
  Readonly<{ serial: string; connect(): Promise<void> }>;
type LeaseConnection = {
  kind: 'open' | 'closing' | 'ended';
  tunnel: LeaseTunnel;
  retire?: () => Promise<void>;
};
type Handle = { leaseId: string; adcId?: string };
type LeaseSession = { leaseId: string; device: DeviceInfo };
export type AdcSession = LeaseSession & {
  socketSpec: string;
  adb: AndroidAdbProvider;
  reverses: Reverses;
  requireOnline(): void;
  clipboard:
    | { kind: 'unprobed' }
    | { kind: 'probing'; pending: Promise<AndroidClipboardShellSupport> }
    | { kind: 'known'; support: Exclude<AndroidClipboardShellSupport, 'probe-failed'> };
};
type Allocation = { tv: boolean; rental?: LeaseLifecycleContext['rental'] };

type LeaseAccess<Session> = Readonly<{
  owner: ReturnType<typeof providerRuntimeOwner>;
  runtime: ProviderDeviceRuntime;
  sessionFor(device: DeviceInfo): Session;
  liveSessionFor(device: DeviceInfo): Session | undefined;
  issuedLease(device: DeviceInfo): string | undefined;
}>;

/** What one device protocol adds to the lease lifecycle that ADB and HDC share. */
type LeaseDriver<Session extends LeaseSession, Tunnel extends LeaseTunnel> = Readonly<{
  backend: DeviceLease['backend'];
  isTv(flags: LeaseLifecycleContext['flags']): boolean;
  prepareTunnel(access: Attach, signal: AbortSignal): Tunnel;
  /** `requireLive` refuses once the lease ends. `retire` runs once, while the tunnel is live. */
  openSession(
    lease: Readonly<{ leaseId: string; tv: boolean; tunnel: Tunnel; requireLive(): Session }>,
  ): { session: Session; retire?: () => Promise<void> };
  createInteractor(device: DeviceInfo, session: Session, runner?: RunnerContext): Interactor;
  loadRuntime(
    host: PlatformRuntimeHost,
    lease: LeaseAccess<Session>,
  ): Promise<PlatformRuntimeOwner>;
}>;

function reconciliationKey(leaseId: string) {
  const hash = createHash('sha256');
  hash.update('agent-device:adc:lease:v1\0');
  hash.update(leaseId);
  return hash.digest('hex');
}
export function createLeaseRegistration<Session extends LeaseSession, Tunnel extends LeaseTunnel>(
  config: Credentials,
  driver: LeaseDriver<Session, Tunnel>,
) {
  const source: Direct | Attached =
    config.kind === 'direct'
      ? { kind: 'direct', client: adcClient(config), submitted: new Set() }
      : { ...config };
  const connections = new Map<string, LeaseConnection>();
  const issuedDevices = new Map<string, LeaseSession>();
  async function rent(
    { client, submitted }: Direct,
    handle: Handle,
    { tv, rental }: Allocation,
    control: ProviderLeaseStartControl<Handle>,
  ) {
    const { signal } = control;
    const key = reconciliationKey(handle.leaseId);
    rental?.beforeCreate(key);
    submitted.add(handle.leaseId);
    let record;
    try {
      record = await client.create(key, tv, signal);
    } catch (error) {
      if (
        error instanceof AppError &&
        [400, 401, 402, 403, 422, 429].includes(Number(error.details?.httpStatus))
      ) {
        submitted.delete(handle.leaseId);
      }
      throw error;
    }
    const id = record.id;
    handle.adcId = id;
    control.rented(handle);
    rental?.rented(id);
    while (record.status === 'queued') {
      await delay(500, undefined, { signal });
      record = await client.get(id, signal);
    }
    if (record.status !== 'active')
      throw new AppError('COMMAND_FAILED', 'The ADC booking is no longer active.');
    return await client.access(id, signal);
  }
  const table = createProviderLeaseTable<Session, Handle, Allocation>({
    startTimeoutMs: 180_000,
    stopTimeoutMs: 25_000,
    async start({ leaseId }, allocation, control) {
      const { tv, rental } = allocation;
      const { signal } = control;
      const handle: Handle = { leaseId };
      let access;
      if (source.kind === 'attached') {
        if (source.owner !== undefined && source.owner !== leaseId)
          throw new AppError('DEVICE_IN_USE', 'This attached ADC lease already has a session.');
        source.owner = leaseId;
        control.rented(handle);
        rental?.beforeCreate(reconciliationKey(leaseId));
        access = source.access;
      } else {
        access = await rent(source, handle, allocation, control);
      }
      const tunnel = driver.prepareTunnel(access, signal);
      const connection: LeaseConnection = { kind: 'open', tunnel };
      connections.set(leaseId, connection);
      try {
        await tunnel.connect();
        signal.throwIfAborted();
      } catch (error) {
        // Keep the original error. The lease table retries any unfinished close in stop().
        await tunnel.close().catch(() => {});
        throw error;
      }
      const terminal = () => {
        // The supervisor also exits during intentional teardown.
        if (connection.kind === 'closing') return;
        connection.kind = 'ended';
        void table.release(leaseId).catch(() => {});
      };
      tunnel.closed.addEventListener('abort', terminal, { once: true });
      if (tunnel.closed.aborted) throw connectionClosed('ADC tunnel closed.');
      const { session, retire } = driver.openSession({
        leaseId,
        tv,
        tunnel,
        requireLive: () => requireLive(table.live(leaseId)),
      });
      connection.retire = retire;
      return { status: 'ready', session, handle };
    },
    async stop(handle) {
      const { leaseId, adcId } = handle;
      const connection = connections.get(leaseId);
      if (connection?.kind === 'open') connection.kind = 'closing';
      // Retire the helper once, while the tunnel is live, even if ending the booking needs a retry.
      if (connection?.retire) {
        const { retire } = connection;
        delete connection.retire;
        await retire().catch(() => {});
      }
      try {
        if (source.kind === 'direct' && adcId) {
          await source.client.end(adcId);
          delete handle.adcId;
        }
      } finally {
        if (connection) {
          await connection.tunnel.close();
          if (connection.kind === 'closing') connections.delete(leaseId);
        }
        if (source.kind === 'attached' && source.owner === leaseId) delete source.owner;
      }
      if (source.kind === 'direct') source.submitted.delete(leaseId);
    },
    handleKey: ({ leaseId }) => leaseId,
    async findByLease({ leaseId }) {
      if (source.kind === 'attached' || !source.submitted.has(leaseId)) return { leaseId };
      const adcId = await source.client.find(reconciliationKey(leaseId));
      if (!adcId)
        throw new AppError('COMMAND_FAILED', 'ADC has not confirmed the booking outcome.');
      return { leaseId, adcId };
    },
    shuttingDown: () => new AppError('COMMAND_FAILED', 'ADC is shutting down.'),
    releasing: () => new AppError('COMMAND_FAILED', 'ADC lease is being released.'),
    gaveUp: () => new AppError('COMMAND_FAILED', 'ADC allocation was canceled or timed out.'),
    cleanupPending: (_owed, _scope, cause) =>
      new AppError('COMMAND_FAILED', 'ADC lease cleanup is still pending.', undefined, cause),
  });
  const instance = providerRuntimeInstance('adc', [
    ['credential', config.kind === 'direct' ? config.key : config.access.token],
    ['endpoint', config.kind === 'direct' ? config.origin.origin : config.access.url.href],
  ]);
  function requireLive(session: Session | undefined): Session {
    if (!session) throw connectionClosed('ADC lease is closed.');
    return session;
  }
  function issuedLease(device: DeviceInfo) {
    const issued = issuedDevices.get(device.id);
    if (issued?.device.platform !== device.platform || issued.device.target !== device.target)
      return undefined;
    return issued.leaseId;
  }
  function liveSessionFor(device: DeviceInfo) {
    const leaseId = issuedLease(device);
    return leaseId === undefined ? undefined : table.live(leaseId);
  }
  const sessionFor = (device: DeviceInfo) => requireLive(liveSessionFor(device));
  async function reportClosedTunnel(leaseId: string): Promise<never> {
    await table.release(leaseId);
    throw new AppError('COMMAND_FAILED', 'The ADC device connection ended.', {
      reason: LEASE_REASONS.instanceEnded.reason,
      hint: 'Open the app again in the same session. If that fails, connect again.',
    });
  }
  const owner = providerRuntimeOwner('adc', instance);
  const runtime: ProviderDeviceRuntime = {
    provider: 'adc',
    rentalRecoveryPrincipal: instance,
    leaseLifecycle: {
      async allocate(lease, context) {
        if (lease.leaseProvider !== 'adc' || lease.backend !== driver.backend) return undefined;
        if (connections.get(lease.leaseId)?.kind === 'ended')
          return await reportClosedTunnel(lease.leaseId);
        const tv = driver.isTv(context?.flags);
        const session = await table.allocate(
          lease,
          { tv, rental: context?.rental },
          {
            ...context,
            requireJoinable(previous) {
              if (previous.tv !== tv)
                throw new AppError(
                  'INVALID_ARGS',
                  'ADC lease already selected a different form factor.',
                );
            },
          },
        );
        // A dropped tunnel ends the live session before the daemon releases its device identity.
        issuedDevices.set(session.device.id, session);
        return { device: session.device };
      },
      async recoverRental(lease, identity, recordInstance) {
        if (lease.leaseProvider !== 'adc') return false;
        if (source.kind === 'attached') return true;
        let id = identity.instanceId;
        if (!id) {
          if (!identity.reconciliationKey) return false;
          id = await source.client.find(identity.reconciliationKey);
          if (!id) return false;
          recordInstance(id);
        }
        await source.client.end(id);
        return true;
      },
      async heartbeat(lease) {
        if (lease.leaseProvider !== 'adc' || connections.get(lease.leaseId)?.kind !== 'ended')
          return undefined;
        return await reportClosedTunnel(lease.leaseId);
      },
      async release(lease) {
        if (lease.leaseProvider !== 'adc') return undefined;
        try {
          const released = await table.release(lease.leaseId);
          const state = connections.get(lease.leaseId);
          const serial =
            released?.session?.device.id ??
            (state?.kind === 'ended' ? state.tunnel.serial : undefined);
          if (serial !== undefined && issuedDevices.get(serial)?.leaseId === lease.leaseId) {
            issuedDevices.delete(serial);
          }
          if (state?.kind === 'ended') connections.delete(lease.leaseId);
          return { release: 'confirmed' };
        } catch (error) {
          return { release: 'unknown', error };
        }
      },
    },
    async deviceInventoryProvider(request) {
      if (request.leaseProvider !== 'adc' || !request.leaseId) return null;
      const live = table.live(request.leaseId);
      return live && matchesPlatformSelector(live.device, request.platform) ? [live.device] : [];
    },
    getInteractor(device, runner) {
      if (!runtime.ownsDevice(device)) return undefined;
      return driver.createInteractor(device, sessionFor(device), runner);
    },
    ownsDevice(device) {
      return issuedLease(device) !== undefined;
    },
    async shutdown() {
      await table.shutdown();
      issuedDevices.clear();
      connections.clear();
    },
  };
  return {
    runtime,
    platformModule: {
      owner,
      loadRuntime: (host: PlatformRuntimeHost) =>
        driver.loadRuntime(host, { owner, runtime, sessionFor, liveSessionFor, issuedLease }),
    },
  };
}

export function createRegistration(
  config: Credentials,
  env: NodeJS.ProcessEnv,
  android: Pick<
    ProviderAndroidHost,
    | 'createLeaseInteractor'
    | 'bindRuntimeHints'
    | 'bindDeployment'
    | 'bindPerformance'
    | 'bindAppLogs'
    | 'getForegroundApp'
    | 'createAdbRoute'
    | 'closeAdbRoute'
  >,
) {
  return createLeaseRegistration<AdcSession, ReturnType<typeof prepareAdb>>(config, {
    backend: 'android-instance',
    isTv: (flags) => formFactor(flags) === 'tv',
    prepareTunnel: (access, signal) => prepareAdb(access, env, signal),
    openSession({ leaseId, tv, tunnel, requireLive }) {
      const device: DeviceInfo = {
        platform: 'android',
        kind: 'device',
        id: tunnel.serial,
        booted: true,
        name: tv ? 'ADC Android TV' : 'ADC Android phone',
        target: tv ? 'tv' : 'mobile',
      };
      // The table stops answering for a lease before the driver stops it, so teardown needs
      // this tunnel's own socket. Public calls still check the lease even if the serial is reused.
      const route = android.createAdbRoute({
        teardown: createAdbProvider(device.id, () => tunnel.socketSpec, env).exec,
      });
      const socket = () => {
        const { socketSpec } = requireLive();
        tunnel.requireOnline();
        return socketSpec;
      };
      const adb = createAdbProvider(device.id, socket, env, route, tunnel);
      return {
        session: {
          leaseId,
          socketSpec: tunnel.socketSpec,
          device,
          adb,
          reverses: tunnel.reverses,
          requireOnline: tunnel.requireOnline,
          clipboard: { kind: 'unprobed' },
        },
        retire: () => android.closeAdbRoute(route),
      };
    },
    createInteractor: (device, { adb }, runner) =>
      android.createLeaseInteractor(device, adb, runner),
    async loadRuntime(host, { owner, runtime, sessionFor, liveSessionFor, issuedLease }) {
      const { createPlatformOwner } = await import('./platform.ts');
      return createPlatformOwner(
        owner,
        runtime,
        host,
        android,
        sessionFor,
        liveSessionFor,
        issuedLease,
      );
    },
  });
}
