import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from 'vitest';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { AppError } from '@agent-device/kernel/errors';
import {
  confirmedCaptureStopRequest,
  sendRemoteCapture,
  retireSuccessfulCaptureStop,
} from '../capture-destination-record.ts';
import { materializeRemoteArtifacts } from '../daemon-artifacts.ts';

const endpoint = 'https://capture.example.test/api';
const success = { ok: true as const, data: {} };
const confirmed = (req: DaemonWireRequest) => ({
  ok: true as const,
  data: { clientCaptureId: req.meta?.captureId },
});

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

function captureRecordPath(stateDir: string): string {
  const root = path.join(stateDir, 'remote-connections', 'capture-destinations');
  const [scope] = fs.readdirSync(root);
  if (!scope) throw new Error('Missing capture session record directory');
  const [recordName] = fs.readdirSync(path.join(root, scope));
  if (!recordName) throw new Error('Missing capture record');
  return path.join(root, scope, recordName);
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
      async (req) => confirmed(req),
    );
    const sent: DaemonWireRequest[] = [];
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        sent.push(req);
        const answer = confirmed(req);
        expect(
          (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
        ).toBe(destination);
        await materializeRemoteArtifacts(
          { baseUrl: endpoint, token: 'test' },
          req,
          answer,
          createTestHostEnvironment(),
          stateDir,
        );
        return answer;
      },
    );
    expect(sent[0]?.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    expect(sent[0]?.meta?.captureId).toBeTypeOf('string');
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        sent.push(req);
        return success;
      },
    );
    expect(sent[1]?.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    expect(sent[1]?.meta?.captureId).toBeUndefined();
  },
);

test('a pathless new start replaces an older destination without reusing its path', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start', '/client/old.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  let newCaptureId: string | undefined;
  await sendRemoteCapture(endpoint, request('start'), stateDir, async (start) => {
    newCaptureId = start.meta?.captureId;
    await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
      expect(req.meta?.captureId).toBeUndefined();
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
    return confirmed(start);
  });
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.captureId).toBe(newCaptureId);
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
      async (req) => confirmed(req),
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
      expect(req.meta?.captureId).toBeUndefined();
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
  },
);

test.each(['trace', 'perf'] as const)(
  '%s rejected repeat start preserves the confirmed destination',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    let firstCaptureId: string | undefined;
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/first.trace', { family }),
      stateDir,
      async (req) => {
        firstCaptureId = req.meta?.captureId;
        return confirmed(req);
      },
    );
    const refused = await sendRemoteCapture(
      endpoint,
      request('start', '/client/second.trace', { family }),
      stateDir,
      async () => ({
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: 'capture already active',
          details: { reason: 'capture-already-active', clientCaptureId: firstCaptureId },
        },
      }),
    );
    expect(refused.ok).toBe(false);
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        const answer = confirmed(req);
        expect(
          (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
        ).toBe('/client/first.trace');
        return answer;
      },
    );
  },
);

test.each(['trace', 'perf'] as const)(
  '%s HTTP refusal of a repeat start preserves the confirmed destination and original error',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    let activeId: string | undefined;
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/first.trace', { family }),
      stateDir,
      async (req) => {
        activeId = req.meta?.captureId;
        return confirmed(req);
      },
    );
    const refusal = new AppError('INVALID_ARGS', 'capture already active', {
      reason: 'capture-already-active',
      clientCaptureId: activeId,
    });
    await expect(
      sendRemoteCapture(
        endpoint,
        request('start', '/client/second.trace', { family }),
        stateDir,
        async () => {
          throw refusal;
        },
      ),
    ).rejects.toBe(refusal);
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBe(activeId);
        const answer = confirmed(req);
        expect(
          (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
        ).toBe('/client/first.trace');
        return answer;
      },
    );
  },
);

test.each(['trace', 'perf'] as const)(
  '%s refuses a pathless stop after a foreign capture claims the session',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/owned.trace', { family }),
      stateDir,
      async (req) => confirmed(req),
    );
    const refusal = await sendRemoteCapture(
      endpoint,
      request('start', '/client/new.trace', { family }),
      stateDir,
      async () => ({
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: 'capture already active',
          details: { reason: 'capture-already-active', clientCaptureId: 'foreign-capture' },
        },
      }),
    );
    expect(refusal.ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(captureRecordPath(stateDir), 'utf8')).certainty).toBe(
      'foreign',
    );
    let dispatched = false;
    await expect(
      sendRemoteCapture(endpoint, request('stop', undefined, { family }), stateDir, async () => {
        dispatched = true;
        return success;
      }),
    ).rejects.toMatchObject({ details: { reason: 'capture-identity-mismatch' } });
    expect(dispatched).toBe(false);
    const failedExplicitStop = await sendRemoteCapture(
      endpoint,
      request('stop', '/client/explicit.trace', { family }),
      stateDir,
      async () => ({ ok: false, error: { code: 'COMMAND_FAILED', message: 'stop failed' } }),
    );
    expect(failedExplicitStop.ok).toBe(false);
    await expect(
      sendRemoteCapture(endpoint, request('stop', undefined, { family }), stateDir, async () => {
        dispatched = true;
        return success;
      }),
    ).rejects.toMatchObject({ details: { reason: 'capture-identity-mismatch' } });
    expect(dispatched).toBe(false);
    await sendRemoteCapture(
      endpoint,
      request('stop', '/client/explicit.trace', { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBeUndefined();
        expect(req.meta?.clientArtifactPaths?.outPath).toBe('/client/explicit.trace');
        return success;
      },
    );
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBeUndefined();
        return success;
      },
    );
  },
);

test('a late explicit-stop reply cannot clear a newer confirmed capture', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start', '/client/old.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/retry.trace'),
    stateDir,
    async () => ({
      ok: false,
      error: {
        code: 'INVALID_ARGS',
        message: 'capture already active',
        details: { reason: 'capture-already-active', clientCaptureId: 'foreign-capture' },
      },
    }),
  );
  let stopSent!: () => void;
  const stopReachedDaemon = new Promise<void>((resolve) => (stopSent = resolve));
  let finishStop!: () => void;
  const stopCanFinish = new Promise<void>((resolve) => (finishStop = resolve));
  const explicitStop = sendRemoteCapture(
    endpoint,
    request('stop', '/client/explicit.trace'),
    stateDir,
    async () => {
      stopSent();
      await stopCanFinish;
      return success;
    },
  );
  await stopReachedDaemon;
  let newerId: string | undefined;
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/new.trace'),
    stateDir,
    async (req) => {
      newerId = req.meta?.captureId;
      return confirmed(req);
    },
  );
  finishStop();
  await explicitStop;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.captureId).toBe(newerId);
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/new.trace');
    return answer;
  });
});

test.each(['trace', 'perf'] as const)(
  '%s keeps a timed-out own start unknown when a retry names its ID',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    let firstId: string | undefined;
    await expect(
      sendRemoteCapture(
        endpoint,
        request('start', '/client/owned.trace', { family }),
        stateDir,
        async (req) => {
          firstId = req.meta?.captureId;
          throw new Error('timeout after dispatch');
        },
      ),
    ).rejects.toThrow('timeout after dispatch');
    expect(firstId).toBeTypeOf('string');
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/retry.trace', { family }),
      stateDir,
      async () => ({
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: 'capture already active',
          details: { reason: 'capture-already-active', clientCaptureId: firstId },
        },
      }),
    );
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBeUndefined();
        expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
        return success;
      },
    );
  },
);

test.each(['trace', 'perf'] as const)(
  '%s retains a confirmed unnamed capture ID across repeat-start refusal',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    let activeId: string | undefined;
    await sendRemoteCapture(
      endpoint,
      request('start', undefined, { family }),
      stateDir,
      async (req) => {
        activeId = req.meta?.captureId;
        return confirmed(req);
      },
    );
    await sendRemoteCapture(
      endpoint,
      request('start', undefined, { family }),
      stateDir,
      async () => ({
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: 'capture already active',
          details: { reason: 'capture-already-active', clientCaptureId: activeId },
        },
      }),
    );
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBe(activeId);
        const answer = confirmed(req);
        expect(
          (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
        ).toBeUndefined();
        return answer;
      },
    );
  },
);

test('a malformed capture record refuses start and stop before dispatch', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  const file = captureRecordPath(stateDir);
  fs.writeFileSync(file, '{invalid');
  let dispatched = false;
  const send = async () => {
    dispatched = true;
    return success;
  };
  await expect(sendRemoteCapture(endpoint, request('stop'), stateDir, send)).rejects.toMatchObject({
    details: { reason: 'capture-record-invalid' },
  });
  await expect(sendRemoteCapture(endpoint, request('start'), stateDir, send)).rejects.toMatchObject(
    {
      details: { reason: 'capture-record-invalid' },
    },
  );
  expect(dispatched).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');
});

test('an unreadable capture record refuses start and stop before dispatch', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  const file = captureRecordPath(stateDir);
  fs.rmSync(file);
  fs.mkdirSync(file);
  let dispatched = false;
  const send = async () => {
    dispatched = true;
    return success;
  };
  await expect(sendRemoteCapture(endpoint, request('stop'), stateDir, send)).rejects.toMatchObject({
    details: { reason: 'capture-record-invalid' },
  });
  await expect(sendRemoteCapture(endpoint, request('start'), stateDir, send)).rejects.toMatchObject(
    { details: { reason: 'capture-record-invalid' } },
  );
  expect(dispatched).toBe(false);
});

test('a concurrent rejected start does not discard a newly confirmed start', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  let releaseFirst!: () => void;
  const firstReachedDaemon = new Promise<void>((resolve) => (releaseFirst = resolve));
  let finishFirst!: () => void;
  const firstCanFinish = new Promise<void>((resolve) => (finishFirst = resolve));
  let firstId: string | undefined;
  const first = sendRemoteCapture(
    endpoint,
    request('start', '/client/first.trace'),
    stateDir,
    async (req) => {
      firstId = req.meta?.captureId;
      releaseFirst();
      await firstCanFinish;
      return confirmed(req);
    },
  );
  await firstReachedDaemon;
  const second = sendRemoteCapture(
    endpoint,
    request('start', '/client/second.trace'),
    stateDir,
    async () => ({
      ok: false,
      error: {
        code: 'INVALID_ARGS',
        message: 'capture already active',
        details: { reason: 'capture-already-active', clientCaptureId: firstId },
      },
    }),
  );
  await second;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.captureId).toBeUndefined();
    expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    return success;
  });
  finishFirst();
  await first;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/first.trace');
    return answer;
  });
});

test('successful close retires destinations before the same session address is reused', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start', '/client/old.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  await sendRemoteCapture(
    endpoint,
    { ...request('stop'), command: 'close', positionals: [] },
    stateDir,
    async (req) => confirmed(req),
  );
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.captureId).toBeUndefined();
    expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    return success;
  });
});

test('failed close leaves the confirmed destination for a retry', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start', '/client/old.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  await sendRemoteCapture(
    endpoint,
    { ...request('stop'), command: 'close', positionals: [] },
    stateDir,
    async () => ({ ok: false, error: { code: 'COMMAND_FAILED', message: 'close failed' } }),
  );
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/old.trace');
    return answer;
  });
});

test('a different client can reuse the session name without authorizing the old destination', async () => {
  const firstStateDir = mkdtempForTestSync('capture-destination-a-');
  const secondStateDir = mkdtempForTestSync('capture-destination-b-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/a.trace'),
    firstStateDir,
    async (req) => confirmed(req),
  );
  await sendRemoteCapture(
    endpoint,
    { ...request('stop'), command: 'close', positionals: [] },
    secondStateDir,
    async () => success,
  );
  let secondCaptureId: string | undefined;
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/b.trace'),
    secondStateDir,
    async (req) => {
      secondCaptureId = req.meta?.captureId;
      return confirmed(req);
    },
  );
  const oldStop = await sendRemoteCapture(endpoint, request('stop'), firstStateDir, async (req) => {
    expect(req.meta?.captureId).not.toBe(secondCaptureId);
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGS',
        message: 'capture identity changed',
        details: { reason: 'capture-identity-mismatch' },
      },
    };
  });
  expect(oldStop.ok).toBe(false);
  await sendRemoteCapture(endpoint, request('stop'), firstStateDir, async (req) => {
    expect(req.meta?.captureId).toBeUndefined();
    expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
    return success;
  });
});

test.each(['trace', 'perf'] as const)(
  '%s HTTP identity mismatch retires only the rejected capture',
  async (family) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/stale.trace', { family }),
      stateDir,
      async (req) => confirmed(req),
    );
    const refusal = new AppError('INVALID_ARGS', 'capture identity changed', {
      reason: 'capture-identity-mismatch',
    });
    await expect(
      sendRemoteCapture(endpoint, request('stop', undefined, { family }), stateDir, async (req) => {
        expect(req.meta?.captureId).toBeTypeOf('string');
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    await sendRemoteCapture(
      endpoint,
      request('stop', undefined, { family }),
      stateDir,
      async (req) => {
        expect(req.meta?.captureId).toBeUndefined();
        expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
        return success;
      },
    );
  },
);

test('a later confirmed start clears an earlier uncertain start', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/failed.trace'),
    stateDir,
    async () => ({ ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'not open' } }),
  );
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/current.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/current.trace');
    return answer;
  });
});

test('a late failed start cannot make a newer confirmed destination uncertain', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  let firstSent!: () => void;
  const firstReachedDaemon = new Promise<void>((resolve) => (firstSent = resolve));
  let failFirst!: () => void;
  const firstCanFail = new Promise<void>((resolve) => (failFirst = resolve));
  const first = sendRemoteCapture(
    endpoint,
    request('start', '/client/old.trace'),
    stateDir,
    async () => {
      firstSent();
      await firstCanFail;
      return { ok: false, error: { code: 'COMMAND_FAILED', message: 'uncertain' } };
    },
  );
  await firstReachedDaemon;
  await sendRemoteCapture(endpoint, request('start', '/client/new.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  failFirst();
  await first;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/new.trace');
    return answer;
  });
});

test('a delayed close does not retire a capture confirmed after the close was sent', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start', '/client/old.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  let releaseClose!: () => void;
  const closeCanFinish = new Promise<void>((resolve) => (releaseClose = resolve));
  let closeReachedDaemon!: () => void;
  const closeWasSent = new Promise<void>((resolve) => (closeReachedDaemon = resolve));
  const close = sendRemoteCapture(
    endpoint,
    { ...request('stop'), command: 'close', positionals: [] },
    stateDir,
    async () => {
      closeReachedDaemon();
      await closeCanFinish;
      return success;
    },
  );
  await closeWasSent;
  await sendRemoteCapture(endpoint, request('start', '/client/new.trace'), stateDir, async (req) =>
    confirmed(req),
  );
  releaseClose();
  await close;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/new.trace');
    return answer;
  });
});

test('missing or mismatched stop confirmation cannot select a saved path', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(
      (await confirmedCaptureStopRequest(req, success)).meta?.clientArtifactPaths?.outPath,
    ).toBeUndefined();
    expect(
      (await confirmedCaptureStopRequest(req, { ok: true, data: { clientCaptureId: 'other' } }))
        .meta?.clientArtifactPaths?.outPath,
    ).toBeUndefined();
    return success;
  });
});

test.each(['returned', 'thrown'] as const)(
  'repeated %s start failures keep one bounded fail-closed marker',
  async (failure) => {
    const stateDir = mkdtempForTestSync('capture-destination-');
    await sendRemoteCapture(
      endpoint,
      request('start', '/client/old.trace'),
      stateDir,
      async (req) => confirmed(req),
    );
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const start = sendRemoteCapture(
        endpoint,
        request('start', '/client/new.trace'),
        stateDir,
        async () => {
          if (failure === 'thrown') throw new Error('transport uncertain');
          return { ok: false as const, error: { code: 'COMMAND_FAILED', message: 'uncertain' } };
        },
      );
      if (failure === 'thrown') await expect(start).rejects.toThrow('transport uncertain');
      else expect((await start).ok).toBe(false);
    }
    const root = path.join(stateDir, 'remote-connections', 'capture-destinations');
    const [scope] = fs.readdirSync(root);
    expect(scope).toBeDefined();
    if (!scope) throw new Error('Missing capture session record directory');
    const [recordName] = fs.readdirSync(path.join(root, scope));
    expect(recordName).toBeDefined();
    if (!recordName) throw new Error('Missing capture record');
    const record = JSON.parse(fs.readFileSync(path.join(root, scope, recordName), 'utf8'));
    expect(record.pending).toEqual([]);
    expect(record.certainty).toBe('unknown');
    await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
      expect(req.meta?.captureId).toBeUndefined();
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
  },
);

test('a late successful start cannot replace a newer confirmed destination', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => (releaseFirst = resolve));
  let finishFirst!: () => void;
  const firstCanFinish = new Promise<void>((resolve) => (finishFirst = resolve));
  const first = sendRemoteCapture(
    endpoint,
    request('start', '/client/old.trace'),
    stateDir,
    async (req) => {
      releaseFirst();
      await firstCanFinish;
      return confirmed(req);
    },
  );
  await firstStarted;
  let newerCaptureId: string | undefined;
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/new.trace'),
    stateDir,
    async (req) => {
      newerCaptureId = req.meta?.captureId;
      return confirmed(req);
    },
  );
  finishFirst();
  await first;
  await sendRemoteCapture(endpoint, request('stop'), stateDir, async (req) => {
    expect(req.meta?.captureId).toBe(newerCaptureId);
    const answer = confirmed(req);
    expect(
      (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
    ).toBe('/client/new.trace');
    return answer;
  });
});

test('scope and explicit stop path cannot borrow or override another capture destination', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  await sendRemoteCapture(
    endpoint,
    request('stop', undefined, { tenantId: 'tenant-b' }),
    stateDir,
    async (req) => {
      expect(req.meta?.captureId).toBeUndefined();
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
    expect(req.meta?.captureId).toBeUndefined();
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
    async (req) => confirmed(req),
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
      expect(req.meta?.captureId).toBeUndefined();
      expect(req.meta?.clientArtifactPaths?.outPath).toBeUndefined();
      return success;
    });
  }
  await sendRemoteCapture(
    endpoint,
    request('stop', undefined, { family: 'perf' }),
    stateDir,
    async (req) => {
      const answer = confirmed(req);
      expect(
        (await confirmedCaptureStopRequest(req, answer)).meta?.clientArtifactPaths?.outPath,
      ).toBe('/client/owned.trace');
      return answer;
    },
  );
});
