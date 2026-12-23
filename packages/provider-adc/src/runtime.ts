import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { LeaseLifecycleContext, ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type { ProviderAndroidHost } from 'agent-device/plugins/device-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  providerRuntimeOwner,
  providerRuntimeInstance,
} from '@agent-device/contracts/platform-runtime';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { createAdbProvider } from './adb.ts';
import type { AndroidClipboardShellSupport } from '@agent-device/contracts/android-clipboard-support';
import type { AndroidAdbProvider, AndroidAdbRoute } from '@agent-device/platform-android/mechanics';
import { matchesPlatformSelector, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createProviderLeaseTable,
  type ProviderLeaseStartControl,
} from '@agent-device/provision-kit/provider-lease-table';
import { adcClient, type Credentials } from './client.ts';
import { connectAdb } from './tunnel.ts';
import { formFactor } from './target.ts';

type Handle = { leaseId: string; adcId?: string };
export type AdcSession = {
  leaseId: string;
  socketSpec: string;
  device: DeviceInfo;
  adb: AndroidAdbProvider;
  clipboard:
    | { kind: 'unprobed' }
    | { kind: 'probing'; pending: Promise<AndroidClipboardShellSupport> }
    | { kind: 'known'; support: Exclude<AndroidClipboardShellSupport, 'probe-failed'> };
};
type Allocation = { tv: boolean; rental?: LeaseLifecycleContext['rental'] };

function reconciliationKey(leaseId: string) {
  const hash = createHash('sha256');
  hash.update('agent-device:adc:lease:v1\0');
  hash.update(leaseId);
  return hash.digest('hex');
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
  const source =
    config.kind === 'direct' ? { kind: 'direct' as const, client: adcClient(config) } : config;
  const tunnels = new Map<string, Awaited<ReturnType<typeof connectAdb>>>();
  const routes = new Map<string, AndroidAdbRoute>();
  const issuedDevices = new Map<string, { leaseId: string; target: DeviceInfo['target'] }>();
  let attachedOwner: string | undefined;
  const endedTunnels = new Map<string, string>();
  const submitted = new Set<string>();
  async function rent(
    client: ReturnType<typeof adcClient>,
    handle: Handle,
    tv: boolean,
    rental: Allocation['rental'],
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
  const table = createProviderLeaseTable<AdcSession, Handle, Allocation>({
    startTimeoutMs: 180_000,
    stopTimeoutMs: 25_000,
    async start(lease, { tv, rental }, control) {
      const { leaseId } = lease;
      const { signal } = control;
      const handle: Handle = { leaseId };
      let access;
      if (source.kind === 'attached') {
        if (attachedOwner !== undefined && attachedOwner !== leaseId)
          throw new AppError('DEVICE_IN_USE', 'This attached ADC lease already has a session.');
        attachedOwner = leaseId;
        control.rented(handle);
        const key = reconciliationKey(leaseId);
        rental?.beforeCreate(key);
        access = source.access;
      } else {
        access = await rent(source.client, handle, tv, rental, control);
      }
      const tunnel = await connectAdb(access, env, signal);
      if (signal.aborted) {
        await tunnel.close();
        signal.throwIfAborted();
      }
      tunnels.set(leaseId, tunnel);
      const device: DeviceInfo = {
        platform: 'android',
        kind: 'device',
        id: tunnel.serial,
        booted: true,
        name: tv ? 'ADC Android TV' : 'ADC Android phone',
        target: tv ? 'tv' : 'mobile',
      };
      const terminal = () => {
        endedTunnels.set(leaseId, tunnel.serial);
        void table.release(leaseId).catch(() => {});
      };
      tunnel.closed.addEventListener('abort', terminal, { once: true });
      if (tunnel.closed.aborted)
        throw new AppError('DEVICE_NOT_FOUND', 'ADC tunnel closed.', {
          reason: LEASE_REASONS.connectionClosed.reason,
        });
      // Public calls reach this lease only while it is live, never a later lease that reuses the
      // serial. The route's teardown keeps this tunnel's own socket, because the table stops answering
      // for a lease before the driver stops it.
      const route = android.createAdbRoute({
        teardown: createAdbProvider(device.id, () => tunnel.socketSpec, env).exec,
      });
      routes.set(leaseId, route);
      const adb = createAdbProvider(device.id, () => liveSocketSpec(leaseId), env, route);
      const session: AdcSession = {
        leaseId,
        socketSpec: tunnel.socketSpec,
        device,
        adb,
        clipboard: { kind: 'unprobed' },
      };
      return { status: 'ready', session, handle };
    },
    async stop(handle) {
      const tunnel = tunnels.get(handle.leaseId);
      const route = routes.get(handle.leaseId);
      routes.delete(handle.leaseId);
      // The helper retires through the tunnel before the booking ends; a close that cannot reach the
      // device reports the release as uncertain and the lease still ends.
      if (route) await android.closeAdbRoute(route).catch(() => {});
      try {
        if (source.kind === 'direct' && handle.adcId) await source.client.end(handle.adcId);
      } finally {
        if (tunnel) {
          await tunnel.close();
          tunnels.delete(handle.leaseId);
        }
        if (attachedOwner === handle.leaseId) attachedOwner = undefined;
      }
      submitted.delete(handle.leaseId);
    },
    handleKey: (handle) => handle.leaseId,
    async findByLease({ leaseId }) {
      if (source.kind === 'attached' || !submitted.has(leaseId)) return { leaseId };
      const key = reconciliationKey(leaseId);
      const adcId = await source.client.find(key);
      if (!adcId)
        throw new AppError('COMMAND_FAILED', 'ADC has not confirmed the booking outcome.');
      return { leaseId, adcId };
    },
    shuttingDown: () => new AppError('COMMAND_FAILED', 'ADC is shutting down.'),
    releasing: () => new AppError('COMMAND_FAILED', 'ADC lease is being released.'),
    gaveUp: () => new AppError('COMMAND_FAILED', 'ADC allocation was canceled or timed out.'),
    cleanupPending: () => new AppError('COMMAND_FAILED', 'ADC lease cleanup is still pending.'),
  });
  const principal = config.kind === 'direct' ? config.key : config.access.token;
  const origin = config.kind === 'direct' ? config.origin.origin : config.access.url.href;
  const instance = providerRuntimeInstance('adc', [
    ['credential', principal],
    ['endpoint', origin],
  ]);
  function liveSocketSpec(leaseId: string): string {
    const session = table.live(leaseId);
    if (!session)
      throw new AppError('DEVICE_NOT_FOUND', 'ADC lease is closed.', {
        reason: LEASE_REASONS.connectionClosed.reason,
      });
    return session.socketSpec;
  }
  function issuedLease(device: DeviceInfo) {
    const issued = issuedDevices.get(device.id);
    if (!issued || device.platform !== 'android' || issued.target !== device.target)
      return undefined;
    return issued.leaseId;
  }
  function liveSessionFor(device: DeviceInfo) {
    const leaseId = issuedLease(device);
    return leaseId === undefined ? undefined : table.live(leaseId);
  }
  function sessionFor(device: DeviceInfo) {
    const session = liveSessionFor(device);
    if (!session)
      throw new AppError('DEVICE_NOT_FOUND', 'ADC lease is closed.', {
        reason: LEASE_REASONS.connectionClosed.reason,
      });
    return session;
  }
  async function reportClosedTunnel(leaseId: string): Promise<never> {
    await table.release(leaseId);
    throw new AppError('COMMAND_FAILED', 'The ADC device connection ended.', {
      reason: LEASE_REASONS.instanceEnded.reason,
    });
  }
  const owner = providerRuntimeOwner('adc', instance);
  const runtime: ProviderDeviceRuntime = {
    provider: 'adc',
    rentalRecoveryPrincipal: instance,
    leaseLifecycle: {
      async allocate(lease, context) {
        if (lease.leaseProvider !== 'adc' || lease.backend !== 'android-instance') return undefined;
        if (endedTunnels.has(lease.leaseId)) return await reportClosedTunnel(lease.leaseId);
        const tv = formFactor(context?.flags) === 'tv';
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
        issuedDevices.set(session.device.id, {
          leaseId: session.leaseId,
          target: session.device.target,
        });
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
        if (lease.leaseProvider !== 'adc' || !endedTunnels.has(lease.leaseId)) return undefined;
        return await reportClosedTunnel(lease.leaseId);
      },
      async release(lease) {
        if (lease.leaseProvider !== 'adc') return undefined;
        try {
          const released = await table.release(lease.leaseId);
          const serial = released?.session?.device.id ?? endedTunnels.get(lease.leaseId);
          if (serial !== undefined && issuedDevices.get(serial)?.leaseId === lease.leaseId) {
            issuedDevices.delete(serial);
          }
          endedTunnels.delete(lease.leaseId);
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
      const { adb } = sessionFor(device);
      return android.createLeaseInteractor(device, adb, runner);
    },
    ownsDevice(device) {
      return issuedLease(device) !== undefined;
    },
    async shutdown() {
      await table.shutdown();
      issuedDevices.clear();
      endedTunnels.clear();
    },
  };
  return {
    runtime,
    platformModule: {
      owner,
      async loadRuntime(host: PlatformRuntimeHost) {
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
    },
  };
}
