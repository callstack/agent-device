import { daemonLocalSocketPath } from '@agent-device/daemon-contracts/daemon-resolution';
import { once } from 'node:events';
import { withLocalSocket } from '../../core/daemon-policy.ts';
import { withDaemonDiagnosticsScope } from '@agent-device/daemon-contracts/daemon-diagnostics-scope';
import {
  reconcileOrphanedDeviceClaims,
  type DeviceClaimReconciler,
} from '@agent-device/daemon-contracts/device-claims';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DaemonServerMode } from '@agent-device/kernel/contracts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { createDaemonHttpServer } from './http-server.ts';
import { closeDaemonServers, type StartupRollback } from './server-shutdown.ts';
import {
  createSocketServer,
  listenHttpServer,
  listenNetServer,
  type DaemonServer,
} from './transport.ts';

/** Registers each listener for rollback before the next startup operation can fail. */
export async function openDaemonServers(
  mode: DaemonServerMode,
  httpOptions: Parameters<typeof createDaemonHttpServer>[0],
  rollback: StartupRollback,
  stateDir?: string,
): Promise<{
  servers: DaemonServer[];
  localSocket?: true;
  socketPort?: number;
  httpPort?: number;
}> {
  const servers: DaemonServer[] = [];
  rollback.onRollback(() => closeDaemonServers(servers));
  let localSocket: true | undefined;
  let socketPort: number | undefined;
  let httpPort: number | undefined;
  if (mode !== 'http') {
    const server = createSocketServer(httpOptions.handleRequest);
    servers.push(server);
    socketPort = await listenNetServer(server);
    if (stateDir && httpOptions.hostAdminEnabled && process.platform !== 'win32') {
      const file = daemonLocalSocketPath(stateDir, process.pid, socketPort);
      if (Buffer.byteLength(file) < 104) {
        const unix = createSocketServer((req) =>
          withLocalSocket(() => httpOptions.handleRequest(req)),
        );
        try {
          unix.listen(file);
          await once(unix, 'listening');
          servers.push(unix);
          localSocket = true;
        } catch (error) {
          emitDiagnostic({
            level: 'warn',
            phase: 'daemon_local_socket_unavailable',
            data: { error: String(error) },
          });
        }
      }
    }
  }
  if (mode !== 'socket') {
    const server = await createDaemonHttpServer(httpOptions);
    servers.push(server);
    httpPort = await listenHttpServer(server);
  }
  return { servers, socketPort, httpPort, ...(localSocket && { localSocket }) };
}

export async function reconcileDeviceClaimsForDaemonStartup(
  logPath: string,
  reconcile: DeviceClaimReconciler,
  stateDir: string,
  env: EnvMap,
): Promise<void> {
  await withDaemonDiagnosticsScope({ logPath }, async () => {
    try {
      const summary = await reconcileOrphanedDeviceClaims(reconcile, stateDir, env);
      if (summary.examined > 0) {
        emitDiagnostic({ phase: 'device_claim_reconcile', data: summary });
      }
    } catch (error) {
      emitDiagnostic({
        level: 'warn',
        phase: 'device_claim_reconcile_failed',
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  });
}
