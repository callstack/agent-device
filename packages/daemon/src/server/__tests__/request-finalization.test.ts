import { test, expect } from 'vitest';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { finalizeDaemonResponse } from '../request-finalization.ts';
test('finalizeDaemonResponse preserves handler error hints from details', () => {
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

  const finalized = finalizeDaemonResponse(response);

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.hint).toBe('Run agent-device session list and reuse --session default.');
  }
});

test('finalizeDaemonResponse keeps a network error code without the cause message', () => {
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

  const finalized = finalizeDaemonResponse(response);

  expect(finalized.ok).toBe(false);
  if (!finalized.ok) {
    expect(finalized.error.message).toBe(
      'The daemon failed to fetch the app source (network error code: ECONNREFUSED)',
    );
    expect(finalized.error.details).toMatchObject({ networkErrorCode: 'ECONNREFUSED' });
    expect(JSON.stringify(finalized.error)).not.toContain('10.0.0.1');
  }
});

test('finalization preserves committed IDs and does not infer registrations from response paths', () => {
  const data = {
    outPath: '/untrusted/reply-path',
    artifacts: [
      {
        field: 'outPath',
        artifactType: 'performance' as const,
        artifactId: 'producer-committed-id',
        localPath: 'agent-device-capture-token',
      },
      {
        field: 'savedScript',
        artifactType: 'session-script' as const,
        path: '/another/reply-path',
      },
    ],
  };
  const response = finalizeDaemonResponse({ ok: true, data });
  expect(response.ok && response.data).toBe(data);
});
