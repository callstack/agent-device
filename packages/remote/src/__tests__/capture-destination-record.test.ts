import { test, expect } from 'vitest';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { sendRemoteCapture, retireSuccessfulCaptureStop } from '../capture-destination-record.ts';
import { materializeRemoteArtifacts } from '../daemon-artifacts.ts';

const endpoint = 'https://capture.example.test/api';
const success = { ok: true as const, data: {} };

function request(
  action: 'start' | 'stop',
  outPath?: string,
  options: {
    family?: 'trace' | 'perf';
    perfKind?: 'perfetto' | 'xctrace';
    tenantId?: string;
    runId?: string;
    leaseId?: string;
    session?: string;
  } = {},
): DaemonWireRequest {
  return {
    token: 'test',
    command: options.family ?? 'trace',
    session: options.session ?? 'device-a',
    positionals:
      options.family === 'perf' ? ['trace', action, options.perfKind ?? 'perfetto'] : [action],
    meta: {
      tenantId: options.tenantId ?? 'tenant-a',
      runId: options.runId ?? 'run-a',
      leaseId: options.leaseId ?? 'lease-a',
      ...(outPath ? { clientArtifactPaths: { outPath } } : {}),
    },
  };
}

test.each(['trace', 'perf'] as const)(
  '%s stop replays its own start path and retires it',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    const destination = '/client/captures/owned.trace';
    await sendRemoteCapture(
      endpoint,
      request('start', destination, { family }),
      stateDir,
      async () => success,
    );
    let sent: DaemonWireRequest | undefined;
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        sent = req;
        await materializeRemoteArtifacts(
          { baseUrl: endpoint, token: 'test' },
          req,
          success,
          createTestHostEnvironment(),
          stateDir,
        );
        return success;
      },
    );
    expect(sent?.meta?.clientArtifactPaths?.outPath).toBe(destination);
    sent = undefined;
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        sent = req;
        return success;
      },
    );
    expect(sent?.meta?.clientArtifactPaths?.outPath).toBeUndefined();
  },
);

test('a pathless new start invalidates an older destination before dispatch', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/old.trace'),
    stateDir,
    async () => success,
  );
  await sendRemoteCapture(endpoint, request('start'), stateDir, async () => {
    await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
    return success;
  });
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    return success;
  });
});

test.each(['returned', 'thrown'] as const)(
  'a forged undispatched %s failure cannot restore the old destination',
  async (failure) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/old.trace'),
      stateDir,
      async () => success,
    );
    const start = sendRemoteCapture(endpoint, request('start'), stateDir, async () => {
      if (failure === 'thrown') throw { details: { dispatched: 'no' } };
      return {
        ok: false,
        error: { code: 'COMMAND_FAILED', message: 'refused', details: { dispatched: 'no' } },
      };
    });
    if (failure === 'thrown')
      await expect(start).rejects.toMatchObject({ details: { dispatched: 'no' } });
    else expect((await start).ok).toBe(false);
    await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
  },
);

test('scope and explicit stop path cannot borrow or override another capture destination', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async () => success,
  );
  await sendRemoteCapture(
    endpoint,
    request('stop', undefined, { tenantId: 'tenant-b' }),
    stateDir,
    async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    },
  );
  await sendRemoteCapture(
    endpoint,
    request('stop', '/client/explicit.trace'),
    stateDir,
    async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBe('/client/explicit.trace');
      await retireSuccessfulCaptureStop(req);
      return success;
    },
  );
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    return success;
  });
});

test('endpoint, tenant, run, lease, session, and capture kind each isolate destinations', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace', { family: 'perf' }),
    stateDir,
    async () => success,
  );
  const variants = [
    { baseUrl: `${endpoint}/other`, options: { family: 'perf' as const } },
    { baseUrl: endpoint, options: { family: 'perf' as const, tenantId: 'tenant-b' } },
    { baseUrl: endpoint, options: { family: 'perf' as const, runId: 'run-b' } },
    { baseUrl: endpoint, options: { family: 'perf' as const, leaseId: 'lease-b' } },
    { baseUrl: endpoint, options: { family: 'perf' as const, session: 'device-b' } },
    { baseUrl: endpoint, options: { family: 'trace' as const } },
    { baseUrl: endpoint, options: { family: 'perf' as const, perfKind: 'xctrace' as const } },
  ];
  for (const { baseUrl, options } of variants) {
    await sendRemoteCapture(baseUrl, request('stop', undefined, options), stateDir, async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
  }
  await sendRemoteCapture(
    endpoint,
    request('stop', undefined, { family: 'perf' }),
    stateDir,
    async (req) => {
      expect(req.meta?.clientArtifactPaths?.outPath).toBe('/client/owned.trace');
      return success;
    },
  );
});
