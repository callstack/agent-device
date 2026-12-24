import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { createWebSocketStream } from 'ws';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ProviderHostCapabilities } from 'agent-device/plugins/device-host';
import type { HarmonyProviderBinding } from '@agent-device/contracts/platform-plugin';
import type { ProviderDeviceRuntime } from '@agent-device/contracts/device';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import {
  providerRuntimeInstance,
  providerRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { matchesPlatformSelector, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { createProviderLeaseTable } from '@agent-device/provision-kit/provider-lease-table';
import type { Attach } from './client.ts';

function disconnected() {
  return new AppError('COMMAND_FAILED', 'OpenHarmony lease connection ended.', {
    reason: LEASE_REASONS.instanceEnded.reason,
  });
}

export function hdcTunnel(
  access: Attach,
  hdc: Pick<HarmonyProviderBinding, 'launch' | 'startServer'>,
) {
  let socket: Socket | undefined;
  let ws: WebSocket | undefined;
  let process: Awaited<ReturnType<typeof hdc.startServer>> | undefined;
  const closed = new AbortController();
  const server = createServer((client) => {
    if (socket || closed.signal.aborted) {
      client.destroy();
      return;
    }
    socket = client;
    ws = new WebSocket(access.url, {
      headers: { Authorization: 'Bearer ' + access.token },
      handshakeTimeout: 10_000,
    });
    const stream = createWebSocketStream(ws);
    stream.on('error', () => client.destroy());
    ws.on('close', () => client.destroy());
    client.on('error', () => client.destroy());
    client.on('close', () => {
      closed.abort(disconnected());
      ws?.terminate();
    });
    client.pipe(stream);
    stream.pipe(client);
  });
  return {
    closed: closed.signal,
    async connect(signal: AbortSignal) {
      signal.throwIfAborted();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening', { signal });
      const address = server.address();
      if (!address || typeof address === 'string') throw disconnected();
      const serial = '127.0.0.1:' + address.port;
      process = await hdc.startServer();
      const ended = () => closed.abort(disconnected());
      void process.wait.then(ended, ended);
      if (closed.signal.aborted) {
        await process.terminate();
        throw disconnected();
      }
      const budget = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(20_000)]);
      const options = { signal: budget, timeoutMs: 5000 };
      await hdc.launch(['tconn', serial], options);
      for (;;) {
        budget.throwIfAborted();
        const result = await hdc.launch(['list', 'targets'], options);
        const targets = result.stdout.trim().split(/\s+/);
        if (targets.includes(serial) && ws?.readyState === WebSocket.OPEN) return serial;
        await delay(200, undefined, { signal: budget });
      }
    },
    async close() {
      closed.abort(disconnected());
      socket?.destroy();
      ws?.terminate();
      await process?.terminate();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The Router owns billing and release. This runtime owns just the scoped HDC connection. */
export async function harmonyRegistration(
  access: Attach,
  loadHarmony: NonNullable<ProviderHostCapabilities['loadHarmony']>,
) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  reservation.close();
  if (!address || typeof address === 'string') throw disconnected();
  const prefix = path.join(tmpdir(), 'adc-hdc-');
  const directory = await mkdtemp(prefix);
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const binding = await loadHarmony(address.port, directory);
    return {
      ...registration(access, binding),
      async dispose() {
        try {
          await binding.close();
        } finally {
          await cleanup();
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function registration(access: Attach, binding: HarmonyProviderBinding) {
  const instance = providerRuntimeInstance('adc', [
    ['credential', access.token],
    ['endpoint', access.url.href],
  ]);
  const owner = providerRuntimeOwner('adc', instance);
  let current: { leaseId: string; tunnel: ReturnType<typeof hdcTunnel> } | undefined;
  const table = createProviderLeaseTable<DeviceInfo, string, void>({
    startTimeoutMs: 25_000,
    stopTimeoutMs: 5000,
    async start({ leaseId }, _, control) {
      if (current) throw new AppError('DEVICE_IN_USE', 'The ADC lease is already connected.');
      const tunnel = hdcTunnel(access, binding);
      current = { leaseId, tunnel };
      control.rented(leaseId);
      const id = await tunnel.connect(control.signal);
      const session: DeviceInfo = {
        platform: 'harmonyos',
        kind: 'emulator',
        target: 'mobile',
        id,
        booted: true,
        name: 'ADC OpenHarmony phone',
      };
      return { status: 'ready', session, handle: leaseId };
    },
    async stop(id) {
      if (current?.leaseId !== id) return;
      await current.tunnel.close();
      current = undefined;
    },
    handleKey: (id) => id,
    findByLease: async (lease) => lease.leaseId,
    shuttingDown: disconnected,
    releasing: disconnected,
    gaveUp: disconnected,
    cleanupPending: disconnected,
  });
  function ownsDevice(device: DeviceInfo) {
    if (!current || device.platform !== 'harmonyos' || device.target !== 'mobile') return false;
    const leased = table.live(current.leaseId);
    return leased?.id === device.id;
  }
  const runtime: ProviderDeviceRuntime = {
    provider: 'adc',
    rentalRecoveryPrincipal: instance,
    ownsDevice,
    leaseLifecycle: {
      async allocate(lease, context) {
        if (lease.leaseProvider !== 'adc' || lease.backend !== 'harmonyos-instance') return;
        const device = await table.allocate(lease, undefined, context);
        if (current?.tunnel.closed.aborted) throw disconnected();
        return { device };
      },
      async heartbeat(lease) {
        if (lease.leaseId === current?.leaseId && current.tunnel.closed.aborted)
          throw disconnected();
      },
      async release(lease) {
        if (lease.leaseProvider !== 'adc') return;
        await table.release(lease.leaseId);
        return { release: 'confirmed' };
      },
      async recoverRental(lease) {
        return lease.leaseProvider === 'adc';
      },
    },
    async deviceInventoryProvider(request) {
      if (request.leaseProvider !== 'adc' || !request.leaseId) return null;
      const device = table.live(request.leaseId);
      if (!device || current?.tunnel.closed.aborted) return [];
      return matchesPlatformSelector(device, request.platform) ? [device] : [];
    },
    getInteractor(device, runner) {
      if (!ownsDevice(device)) return;
      if (current?.tunnel.closed.aborted) throw disconnected();
      return binding.getInteractor(device, runner);
    },
    shutdown: () => table.shutdown(),
  };
  return {
    runtime,
    platformModule: {
      owner,
      async loadRuntime(platform: PlatformRuntimeHost) {
        const localInteractors: PlatformRuntimeHost['localInteractors'] = {
          async resolve(device, runner) {
            const interactor = runtime.getInteractor(device, runner);
            if (!interactor) throw disconnected();
            return interactor;
          },
        };
        return binding.loadRuntime({ ...platform, localInteractors }, owner, ownsDevice);
      },
    },
  };
}
