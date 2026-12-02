import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';

export const endpoint = 'https://capture.example.test/api';
export const success = { ok: true as const, data: {} };
let daemonStartOrder = 0;

export const confirmed = (req: DaemonWireRequest) => ({
  ok: true as const,
  data: {
    clientCaptureId: req.meta?.captureId,
    ...(req.positionals?.includes('start') ? { captureStartOrder: ++daemonStartOrder } : {}),
  },
});

export function request(
  action: 'start' | 'stop',
  outPath?: string,
  options: {
    family?: 'trace' | 'perf';
    perfKind?: 'perfetto' | 'xctrace';
    tenantId?: string;
    runId?: string;
    leaseId?: string;
    session?: string;
    sessionIsolation?: 'tenant' | 'none';
    token?: string;
  } = {},
): DaemonWireRequest {
  return {
    token: options.token ?? 'test',
    command: options.family ?? 'trace',
    session: options.session ?? 'device-a',
    positionals:
      options.family === 'perf' ? ['trace', action, options.perfKind ?? 'perfetto'] : [action],
    meta: {
      tenantId: options.tenantId ?? 'tenant-a',
      runId: options.runId ?? 'run-a',
      leaseId: options.leaseId ?? 'lease-a',
      sessionIsolation: options.sessionIsolation,
      ...(outPath ? { clientArtifactPaths: { outPath } } : {}),
    },
  };
}

export function captureRecordPath(stateDir: string): string {
  const root = path.join(stateDir, 'remote-connections', 'capture-destinations');
  const [scope] = fs.readdirSync(root);
  if (!scope) throw new Error('Missing capture session record directory');
  const recordName = fs
    .readdirSync(path.join(root, scope))
    .find((entry) => entry.endsWith('.json'));
  if (!recordName) throw new Error('Missing capture record');
  return path.join(root, scope, recordName);
}
