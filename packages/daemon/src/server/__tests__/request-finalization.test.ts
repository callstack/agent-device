import { test, expect } from 'vitest';
import { AppError, defaultHintForCode, normalizeError } from '@agent-device/kernel/errors';
import { finalizeDaemonResponse } from '../request-finalization.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { DaemonArtifactType, DaemonResponse } from '@agent-device/kernel/contracts';
import type { DownloadableArtifactRegistration } from '../../resources/artifact-tracking.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { leaseVerifier } from '../../resources/artifact-tracking.ts';
import {
  asDaemonDeliveredArtifact,
  withCaptureOutputOwnership,
} from '../../core/capture-output-ownership.ts';

test('finalizeDaemonResponse preserves handler error hints from details', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'open',
    positionals: [],
    flags: {},
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'DEVICE_IN_USE',
      message: 'Device is already in use by session "default".',
      details: {
        session: 'default',
        hint: 'Run agent-device session list and reuse --session default.',
      },
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toBe('Run agent-device session list and reuse --session default.');
  }
});

test('finalizeDaemonResponse aims a no-session hint at the request device selector', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'press',
    positionals: ['209', '514'],
    flags: { device: 'PageBot-B' },
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session. Run agent-device open <app> first, then retry the command.',
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toContain('agent-device open <app> --device PageBot-B');
    expect(finalized.error.hint).not.toContain('pass an explicit device selector');
  }
});

test('finalizeDaemonResponse replaces a default no-session hint with the request selector', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    flags: { udid: 'SIM-001' },
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session.',
      hint: defaultHintForCode('SESSION_NOT_FOUND'),
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toContain('agent-device open <app> --udid SIM-001');
    expect(finalized.error.hint).not.toBe(defaultHintForCode('SESSION_NOT_FOUND'));
  }
});

test('finalizeDaemonResponse preserves a producer-set no-session hint', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'press',
    positionals: ['209', '514'],
    flags: { device: 'PageBot-B' },
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session.',
      hint: 'Run agent-device session list and reuse --session blue-team-test.',
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toBe(
      'Run agent-device session list and reuse --session blue-team-test.',
    );
  }
});

test('finalizeDaemonResponse preserves an empty producer-set no-session hint', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'press',
    positionals: ['209', '514'],
    flags: { device: 'PageBot-B' },
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session.',
      hint: '',
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toBe('');
  }
});

test('finalizeDaemonResponse keeps every identity selector in the no-session hint', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'press',
    positionals: ['209', '514'],
    flags: { device: 'PageBot-B', udid: 'SIM-001' },
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session.',
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toContain(
      'agent-device open <app> --device PageBot-B --udid SIM-001',
    );
  }
});

test('finalizeDaemonResponse keeps the default no-session hint without a device selector', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    flags: {},
  };
  const response: DaemonResponse = {
    ok: false,
    error: {
      code: 'SESSION_NOT_FOUND',
      message: 'No active session.',
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toBe(defaultHintForCode('SESSION_NOT_FOUND'));
  }
});

test('finalizeDaemonResponse keeps a network error code without the cause message', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'install-from-source',
    positionals: ['https://example.com/app.apk'],
    flags: {},
  };
  const response: DaemonResponse = {
    ok: false,
    error: normalizeError(
      new AppError(
        'COMMAND_FAILED',
        'The daemon failed to fetch the app source (network error code: ECONNREFUSED)',
        { networkErrorCode: 'ECONNREFUSED' },
        Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }),
      ),
    ),
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.message).toBe(
      'The daemon failed to fetch the app source (network error code: ECONNREFUSED)',
    );
    expect(finalized.error.details).toMatchObject({ networkErrorCode: 'ECONNREFUSED' });
    expect(JSON.stringify(finalized.error)).not.toContain('10.0.0.1');
  }
});

test('finalizeDaemonResponse registers downloadable artifact type', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'record',
    positionals: ['stop'],
    meta: { tenantId: 'tenant-a' },
  };
  const response: DaemonResponse = {
    ok: true,
    data: {
      artifacts: [
        {
          field: 'telemetryPath',
          artifactType: 'screen-recording-telemetry',
          path: '/tmp/telemetry.json',
          localPath: '/client/telemetry.json',
          fileName: 'telemetry.json',
        },
        {
          field: 'rawPath',
          artifactType: undefined,
          path: '/tmp/raw.bin',
          localPath: '/client/raw.bin',
          fileName: 'raw.bin',
        },
      ],
    },
  };
  const tracked: Array<{
    artifactPath: string;
    owner: DownloadableArtifactRegistration['owner'];
    artifactType?: DaemonArtifactType;
    fileName?: string;
  }> = [];

  const finalized = finalizeDaemonResponse(req, response, (opts) => {
    tracked.push(opts);
    return `artifact-id-${tracked.length}`;
  });

  expect(finalized).toEqual({
    ok: true,
    data: {
      artifacts: [
        {
          field: 'telemetryPath',
          artifactType: 'screen-recording-telemetry',
          artifactId: 'artifact-id-1',
          fileName: 'telemetry.json',
          localPath: '/client/telemetry.json',
        },
        {
          field: 'rawPath',
          artifactId: 'artifact-id-2',
          fileName: 'raw.bin',
          localPath: '/client/raw.bin',
        },
      ],
    },
  });
  // The untyped artifact must omit the key entirely (optional wire contract),
  // not carry an explicit undefined — toEqual alone cannot tell these apart.
  const finalizedArtifacts =
    finalized.ok === true
      ? (finalized.data?.artifacts as Array<Record<string, unknown>>)
      : undefined;
  expect(finalizedArtifacts?.[1]).not.toHaveProperty('artifactType');
  expect(tracked).toEqual([
    {
      artifactPath: '/tmp/telemetry.json',
      owner: { tenantId: 'tenant-a', leaseVerifier: null },
      artifactType: 'screen-recording-telemetry',
      fileName: 'telemetry.json',
    },
    {
      artifactPath: '/tmp/raw.bin',
      owner: { tenantId: 'tenant-a', leaseVerifier: null },
      artifactType: undefined,
      fileName: 'raw.bin',
    },
  ]);
});

test('finalizeDaemonResponse registers an unexpected output artifact without a client path', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    meta: { tenantId: 'tenant-a' },
  };
  const response: DaemonResponse = {
    ok: true,
    data: {
      fallbackScreenshotPath: '/tmp/snapshot-fallback.png',
      artifacts: [
        {
          field: 'fallbackScreenshotPath',
          artifactType: 'screenshot',
          path: '/tmp/snapshot-fallback.png',
          fileName: 'snapshot-fallback.png',
        },
      ],
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => 'artifact-id');

  expect(finalized).toEqual({
    ok: true,
    data: {
      fallbackScreenshotPath: '/tmp/snapshot-fallback.png',
      artifacts: [
        {
          field: 'fallbackScreenshotPath',
          artifactType: 'screenshot',
          artifactId: 'artifact-id',
          fileName: 'snapshot-fallback.png',
          localPath: undefined,
        },
      ],
    },
  });
});

test('finalizeDaemonResponse leaves unrelated local-path artifacts unregistered', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'record',
    positionals: ['stop'],
  };
  const response: DaemonResponse = {
    ok: true,
    data: {
      artifacts: [
        {
          field: 'recordingPath',
          artifactType: 'screen-recording',
          path: '/tmp/recording.mp4',
          fileName: 'recording.mp4',
        },
      ],
    },
  };

  const finalized = finalizeDaemonResponse(req, response, () => {
    throw new Error('local-only artifact must not be registered');
  });

  expect(finalized).toEqual(response);
});

test('a screenshot response path alone does not register an artifact', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'screenshot',
    positionals: [],
    internal: { publicNetworkOnly: true },
    meta: { clientArtifactPaths: { path: '/client/screenshot.png' } },
  };
  const response: DaemonResponse = { ok: true, data: { path: '/tmp/screenshot.png' } };

  expect(
    finalizeDaemonResponse(req, response, () => {
      throw new Error('A screenshot needs a producer-committed artifact');
    }),
  ).toEqual(response);
});

test('a committed screenshot keeps its ID alongside a delivered script revision', () => {
  const screenshot = {
    field: 'path',
    artifactType: 'screenshot' as const,
    artifactId: 'producer-id',
    fileName: 'screenshot.png',
    localPath: '/client/screenshot.png',
  };
  const script = asDaemonDeliveredArtifact(
    {
      field: 'savedScript',
      artifactType: 'session-script',
      path: '/daemon/session.ad',
      scriptPublicationId: 'publication',
      scriptRevision: 2,
    },
    { tenantId: 'tenant-a', leaseVerifier: null },
  );
  const tracked: DownloadableArtifactRegistration[] = [];
  const response = finalizeDaemonResponse(
    { token: 'token', session: 'default', command: 'screenshot', positionals: [] },
    { ok: true, data: { artifacts: [screenshot, script] } },
    (entry) => {
      tracked.push(entry);
      return 'script-id';
    },
  );

  expect(response).toMatchObject({
    ok: true,
    data: {
      artifacts: [screenshot, { artifactId: 'script-id', scriptRevision: 2 }],
    },
  });
  expect(tracked.map(({ artifactPath }) => artifactPath)).toEqual(['/daemon/session.ad']);
});

test('finalizeDaemonResponse registers the display rotation a handler put on its own artifact', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
  };
  const tracked: DownloadableArtifactRegistration[] = [];
  const fallbackArtifact = {
    field: 'fallbackScreenshotPath',
    artifactType: 'screenshot' as const,
    path: '/tmp/snapshot-fallback.png',
    fileName: 'snapshot-fallback.png',
    displayRotation: 'landscape-right' as const,
  };

  finalizeDaemonResponse(
    req,
    { ok: true, data: { artifacts: [fallbackArtifact] } },
    (registration) => {
      tracked.push(registration);
      return 'artifact-id';
    },
  );

  expect(tracked[0]?.displayRotation).toBe('landscape-right');
});

test('finalizeDaemonResponse registers no display rotation outside the vocabulary on a handler artifact', () => {
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
  };
  const tracked: DownloadableArtifactRegistration[] = [];
  const fallbackArtifact = {
    field: 'fallbackScreenshotPath',
    artifactType: 'screenshot' as const,
    path: '/tmp/snapshot-fallback.png',
    fileName: 'snapshot-fallback.png',
    displayRotation: 'sideways',
  };

  finalizeDaemonResponse(
    req,
    { ok: true, data: { artifacts: [fallbackArtifact] } },
    (registration) => {
      tracked.push(registration);
      return 'artifact-id';
    },
  );

  expect(tracked).toHaveLength(1);
  expect(tracked[0]).not.toHaveProperty('displayRotation');
});

test.each([
  { name: 'no tenant', requestTenant: undefined },
  { name: 'another tenant', requestTenant: 'tenant-b' },
])(
  'a daemon-delivered artifact registers for its recording tenant on a request with $name',
  ({ requestTenant }) => {
    const registrations: DownloadableArtifactRegistration[] = [];
    const req: DaemonRequest = {
      token: 'token',
      session: 'journey',
      command: 'wait',
      positionals: [],
      meta: requestTenant ? { tenantId: requestTenant } : {},
    };
    const script = asDaemonDeliveredArtifact(
      { field: 'savedScript', artifactType: 'session-script', path: '/tmp/script.ad' },
      { tenantId: 'tenant-a', leaseVerifier: null },
    );

    finalizeDaemonResponse(req, { ok: true, data: { artifacts: [script] } }, (registration) => {
      registrations.push(registration);
      return 'artifact-id';
    });

    expect(registrations.map(({ owner }) => owner.tenantId)).toEqual(['tenant-a']);
  },
);

test('finalize registers each artifact for its producer, not for the request that returns it', () => {
  const lease = new LeaseRegistry().allocateLease({ tenantId: 'tenant', runId: 'record' });
  const scriptOwner = { tenantId: 'tenant', leaseVerifier: leaseVerifier('a'.repeat(32)) };
  const tracked: DownloadableArtifactRegistration[] = [];
  finalizeDaemonResponse(
    {
      token: 'token',
      session: 'default',
      command: 'record',
      positionals: ['stop'],
      internal: { admittedLease: lease },
      meta: { tenantId: 'tenant' },
    },
    {
      ok: true,
      data: withCaptureOutputOwnership(
        {
          artifacts: [
            { field: 'outPath', artifactType: 'screen-recording', path: '/daemon/video.mp4' },
            asDaemonDeliveredArtifact(
              {
                field: 'savedScript',
                artifactType: 'session-script',
                path: '/daemon/session.ad',
              },
              scriptOwner,
            ),
          ],
        },
        'daemon',
        { tenantId: 'tenant-a', leaseVerifier: null },
      ),
    },
    (entry) => {
      tracked.push(entry);
      return 'artifact';
    },
  );
  expect(tracked.map((artifact) => artifact.owner)).toEqual([
    { tenantId: 'tenant-a', leaseVerifier: null },
    scriptOwner,
  ]);
});
