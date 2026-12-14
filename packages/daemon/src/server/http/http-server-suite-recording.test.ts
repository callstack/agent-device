import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import {
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_TENANT_HEADER,
} from '@agent-device/contracts/daemon-http';
import * as retry from '@agent-device/host-kit/retry';
import { AppError } from '@agent-device/kernel/errors';
import {
  ANDROID_EMULATOR,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import {
  cleanupDownloadableArtifact,
  listDownloadableArtifacts,
  trackDownloadableArtifact,
} from '../../resources/artifact-tracking.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { makeRecordRuntimeHarness } from '../../sessions/handlers/__tests__/record-runtime.fixtures.ts';
import { successfulData, withHttp } from './http-output.fixtures.ts';

const video = 'verified-attempt-video';

function suiteHandler(root: string, failCleanup: boolean) {
  const { runtime } = makeRecordRuntimeHarness('http-suite-recording-', {
    device: ANDROID_EMULATOR,
  });
  const leaseRegistry = new LeaseRegistry();
  const lease = leaseRegistry.allocateLease({
    tenantId: 'suite-tenant',
    runId: 'suite-run',
    leaseBackend: 'android-instance',
  });
  const start = runtime.start.getMockImplementation()!;
  runtime.start.mockImplementation(async (input) => {
    fs.writeFileSync(input.outputPath, video);
    return await start(input);
  });

  const recordingFacts = {
    screenRecordingStart: { available: true },
    screenRecordingReattach: { available: true },
    screenRecordingCleanup: { available: true },
  } as const;
  const handle = createRequestHandler({
    host: createTestHostEnvironment({ cwd: root }),
    logPath: path.join(root, 'daemon.log'),
    token: 'test-token',
    leaseRegistry,
    sessionStore: makeSessionStore('http-suite-sessions-'),
    createCommandSurface: fakeCreateCommandSurface,
    trackDownloadableArtifact,
    deviceInventoryGateways: createTestDeviceInventoryGateways({
      local: async () => [ANDROID_EMULATOR],
    }),
    deviceRuntimeGateway: {
      ...lifecycleDeviceRuntimeGateway,
      async inspectFacts(device) {
        const facts = await lifecycleDeviceRuntimeGateway.inspectFacts(device);
        return { ...facts, operations: { ...facts.operations, ...recordingFacts } };
      },
      async bind(request) {
        const binding = await lifecycleDeviceRuntimeGateway.bind(request);
        let startedRecording = false;
        return {
          ...binding,
          facts: {
            ...binding.facts,
            operations: { ...binding.facts.operations, ...recordingFacts },
          },
          operations: {
            ...binding.operations,
            screenRecordingStart: async (input) => {
              startedRecording = true;
              return await runtime.start(input);
            },
            screenRecordingReattach: runtime.reattach,
            screenRecordingCleanup: runtime.cleanup,
          },
          async [Symbol.asyncDispose]() {
            await binding[Symbol.asyncDispose]();
            if (startedRecording && failCleanup) {
              throw new AppError('COMMAND_FAILED', 'Recording cleanup failed', {
                reason: 'recording_cleanup_failed',
              });
            }
          },
        };
      },
    },
  });
  return { handle, lease };
}

test.each([
  'completed',
  'result write failed',
  'cleanup failed',
  'failed without a client directory',
  'failed without recording',
] as const)('remote test reports only published recordings when the suite %s', async (outcome) => {
  const root = mkdtempForTestSync('http-suite-');
  const { handle, lease } = suiteHandler(root, outcome === 'cleanup failed');
  const entry = '/client/flow.ad';
  const script =
    outcome === 'failed without recording'
      ? 'context platform=android\nwait 0\n'
      : 'context platform=android\nopen "com.example.demo"\n';
  const sleep = vi.spyOn(retry, 'sleep').mockResolvedValue(undefined);
  const write = fs.writeFileSync;
  const writer = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (
      outcome !== 'completed' &&
      outcome !== 'cleanup failed' &&
      path.basename(String(file)) === 'result.txt'
    ) {
      if (outcome === 'failed without a client directory') throw new Error('No space left');
      throw new AppError('COMMAND_FAILED', 'Cannot write the attempt result', {
        reason: 'result_write_failed',
        path: String(file),
      });
    }
    write(file, data, options);
  });
  try {
    await withHttp(handle, async (post, base) => {
      const body = await post({
        command: 'test',
        session: 'suite',
        positionals: [entry],
        flags: {
          platform: 'android',
          recordVideo: true,
          replayScriptSources: [{ entry, files: { [entry]: script } }],
        },
        meta: {
          tenantId: lease.tenantId,
          leaseId: lease.leaseId,
          runId: lease.runId,
          leaseBackend: lease.backend,
          sessionExplicit: true,
          ...(outcome === 'failed without a client directory'
            ? {}
            : { clientArtifactPaths: { artifactsDir: '/client/downloads' } }),
        },
      });
      const inventory = await listDownloadableArtifacts(lease, {});
      const recording = inventory.find((item) => item.artifactType === 'screen-recording');
      if (outcome === 'failed without recording') {
        expect(recording).toBeUndefined();
        expect(body.error?.data?.details, JSON.stringify(body)).toEqual({
          reason: 'result_write_failed',
        });
        return;
      }
      expect(recording, JSON.stringify(body)).toBeDefined();
      const output = {
        session: expect.stringMatching(/^suite:test:.*:1-flow:attempt-1$/),
        artifactId: recording!.id,
        fileName: recording!.filename,
      };
      const headers = {
        authorization: 'Bearer test-token',
        [DAEMON_HTTP_TENANT_HEADER]: lease.tenantId,
        [DAEMON_HTTP_LEASE_HEADER]: lease.leaseId,
      };
      if (outcome === 'completed') {
        const data = successfulData(body);
        expect(data.passed).toBe(1);
        expect(data.recordingArtifacts).toEqual([
          { ...output, path: expect.stringMatching(/^\/client\/downloads\//) },
        ]);
        const archiveId = data.artifacts?.[0]?.artifactId;
        const archive = await fetch(`${base}/artifacts/${archiveId}`, { headers });
        expect(archive.status).toBe(200);
        expect(gunzipSync(Buffer.from(await archive.arrayBuffer())).includes(video)).toBe(true);
      } else {
        const error = body.error?.data;
        expect(error?.details, JSON.stringify(error)).toHaveProperty('recordingArtifacts', [
          output,
        ]);
        expect(error?.details).not.toHaveProperty('path');
        if (outcome === 'cleanup failed') {
          expect(error).toMatchObject({
            code: 'COMMAND_FAILED',
            message: 'Recording cleanup failed',
            details: { reason: 'recording_cleanup_failed' },
          });
        } else if (outcome === 'result write failed') {
          expect(error).toMatchObject({
            code: 'COMMAND_FAILED',
            message: 'Cannot write the attempt result',
            details: { reason: 'result_write_failed' },
          });
        } else {
          expect(error).toMatchObject({ code: 'UNKNOWN', message: 'No space left' });
          expect(error?.details?.reason).toBeUndefined();
        }
      }
      const url = `${base}/artifacts/${recording!.id}`;
      for (const field of [DAEMON_HTTP_TENANT_HEADER, DAEMON_HTTP_LEASE_HEADER]) {
        const denied = await fetch(url, { headers: { ...headers, [field]: 'other' } });
        expect(denied.status).toBe(401);
        await denied.arrayBuffer();
      }
      const download = await fetch(url, { headers });
      expect(download.status).toBe(200);
      expect(await download.text()).toBe(video);
    });
  } finally {
    sleep.mockRestore();
    writer.mockRestore();
    for (const item of await listDownloadableArtifacts(lease, {})) {
      cleanupDownloadableArtifact(item.id);
    }
  }
});
