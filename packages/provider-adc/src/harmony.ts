import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderHostCapabilities } from 'agent-device/plugins/device-host';
import type { HarmonyProviderBinding } from '@agent-device/contracts/platform-plugin';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Attach } from './client.ts';
import { connectionClosed, preparePrivateServer } from './private-server.ts';
import { createLeaseRegistration } from './runtime.ts';

const BIND_ATTEMPTS = 3;
// Below the ports the OS assigns to a relay. The readiness probe must never use up the only
// connection of another lease's relay.
const SERVER_PORTS = [20_000, 32_768] as const;

/** The readiness probe must not reach a server that was there before ours. */
async function drawServerPort() {
  for (;;) {
    const port = randomInt(...SERVER_PORTS);
    const candidate = createServer();
    try {
      await once(candidate.listen(port, '127.0.0.1'), 'listening');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
      throw error;
    }
    candidate.close();
    await once(candidate, 'close');
    return port;
  }
}

type HdcCommands = Pick<HarmonyProviderBinding, 'serverCommand' | 'launch'>;

/** HDC takes only TCP addresses, so its server and the relay listen on loopback ports. */
function prepareHdc(access: Attach, hdc: HdcCommands, signal: AbortSignal) {
  // HDC finds a taken port only when it starts, so every attempt gets a new port and directory.
  function prepareAttempt() {
    const server = preparePrivateServer(access, signal);
    const attempt = { server, port: 0, serial: '', dialed: false };
    // The server dials the relay once. Another local process must not get a second connection.
    server.relay.once('connection', (socket) => {
      attempt.dialed = true;
      server.relay.close();
      socket.once('close', server.fault);
    });
    return attempt;
  }
  let current = prepareAttempt();
  let closing = false;
  async function open() {
    const attempt = current;
    const { server } = attempt;
    const port = (attempt.port = await drawServerPort());
    const command = await hdc.serverCommand();
    await server.start('HDC', { ...command, port }, async (budget) => {
      const options = { signal: budget, timeoutMs: 5000 };
      // Without its port HDC exits at once. An answer while it still runs comes from this server.
      await hdc.launch(['list', 'targets'], options);
      budget.throwIfAborted();
      await server.listen(server.relay, { host: '127.0.0.1', port: 0 });
      const relay = server.relay.address() as AddressInfo;
      attempt.serial = '127.0.0.1:' + relay.port;
      await hdc.launch(['tconn', attempt.serial], options);
      for (;;) {
        const { stdout } = await hdc.launch(['list', 'targets', '-v'], options);
        if (isConnected(stdout, attempt.serial)) return;
        await delay(200, undefined, { signal: budget });
      }
    });
  }
  return {
    get serial() {
      return current.serial;
    },
    get closed() {
      return current.server.closed;
    },
    endpoint: () => ({ port: current.port, directory: current.server.directory }),
    async connect() {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await open();
        } catch (error) {
          const unbound = current.server.closed.aborted && !current.dialed;
          if (!unbound || attempt === BIND_ATTEMPTS) throw error;
          await current.server.close();
          if (closing || signal.aborted) throw error;
          current = prepareAttempt();
        }
      }
    },
    close() {
      closing = true;
      return current.server.close();
    },
  };
}

function isConnected(targets: string, serial: string) {
  return targets.split('\n').some((line) => {
    const [target, ...columns] = line.trim().split(/\s+/);
    return target === serial && columns.includes('Connected');
  });
}

/** A cloud-booked HarmonyOS phone. The cloud service owns its billing and release. */
export async function harmonyRegistration(
  access: Attach,
  loadHarmony: ProviderHostCapabilities['loadHarmony'],
) {
  let tunnel: ReturnType<typeof prepareHdc> | undefined;
  const { close, ...binding } = await loadHarmony(() => {
    if (!tunnel || tunnel.closed.aborted) throw connectionClosed('ADC lease is closed.');
    return tunnel.endpoint();
  });
  const registration = createLeaseRegistration(
    { kind: 'attached', access },
    {
      backend: 'harmonyos-instance',
      isTv: () => false,
      prepareTunnel: (attached, signal) => (tunnel = prepareHdc(attached, binding, signal)),
      openSession({ leaseId, tunnel: { serial: id } }) {
        const device: DeviceInfo = {
          platform: 'harmonyos',
          kind: 'emulator',
          target: 'mobile',
          id,
          booted: true,
          name:
            access.apiLevel === 22 ? 'ADC Huawei HarmonyOS NEXT phone' : 'ADC OpenHarmony phone',
        };
        return { session: { leaseId, device } };
      },
      createInteractor: (device, _session, runner) => binding.getInteractor(device, runner),
      loadRuntime(host, { owner, runtime }) {
        const localInteractors: PlatformRuntimeHost['localInteractors'] = {
          async resolve(device, runner) {
            const interactor = runtime.getInteractor(device, runner);
            if (!interactor) throw connectionClosed('ADC lease is closed.');
            return interactor;
          },
        };
        return binding.loadRuntime({ ...host, localInteractors }, owner, runtime.ownsDevice);
      },
    },
  );
  return { ...registration, dispose: close };
}
