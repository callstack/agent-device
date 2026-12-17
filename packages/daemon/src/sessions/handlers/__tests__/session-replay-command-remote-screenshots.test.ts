import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { extractArchiveSafely } from '@agent-device/host-kit/archive';
import { successfulData, withHttp } from '../../../server/http/http-output.fixtures.ts';
import {
  cleanupDownloadableArtifact,
  trackDownloadableArtifact,
} from '../../../resources/artifact-tracking.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { errorResponse } from '@agent-device/kernel/contracts';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import {
  expectOkData,
  makeSessionStore,
} from '../../__tests__/replay-suite/session-test-suite.fixtures.ts';

async function runRemoteTest(steps: string[], publicNetworkOnly = true) {
  const root = mkdtempForTestSync('agent-device-suite-screenshots-');
  const script = path.join(root, 'walk.ad');
  const shots = path.join(root, 'shots');
  const clientRoot = path.join(root, 'client');
  fs.writeFileSync(script, ['context platform=android', ...steps, ''].join('\n'));
  let capture = 0;
  const request = {
    token: 'test-token',
    session: 'suite',
    command: 'test',
    positionals: [script],
    flags: { replayEnv: [`OUT_DIR=${shots}`, 'PAGE=general'], retries: 0 },
    meta: { cwd: root, clientArtifactPaths: { artifactsDir: clientRoot } },
  };
  const dispatch = (req: DaemonRequest) =>
    handleSessionCommands({
      host: createTestHostEnvironment({ cwd: root }),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      sessionStore: makeSessionStore(),
      sessionName: 'suite',
      logPath: path.join(root, 'daemon.log'),
      req,
      invoke: async (req) => {
        if (req.command !== 'screenshot') return errorResponse('COMMAND_FAILED', 'step failed');
        expect(req.positionals?.[0]).toBeUndefined();
        expect(req.flags?.out).toBeUndefined();
        const directory = path.join(root, `capture-${++capture}`);
        fs.mkdirSync(directory);
        const file = path.join(directory, 'screenshot.png');
        fs.writeFileSync(file, `image ${capture}`);
        return { ok: true, data: { path: file } };
      },
    });
  const response = await dispatch({
    ...request,
    ...(publicNetworkOnly ? { internal: { publicNetworkOnly: true } } : {}),
  });
  const data = expectOkData(response);
  const archive = data.artifacts?.[0]?.path;
  if (!archive) throw new Error('Missing test archive');
  const attempt = path.join(archive, 'walk.ad', 'attempt-1');
  expect(fs.existsSync(shots)).toBe(false);
  const clientAttempt = path.join(clientRoot, path.basename(archive), 'walk.ad', 'attempt-1');
  return { data, attempt, clientAttempt, archive, clientRoot, shots, dispatch, request };
}

test('remote test copies resolved screenshot names into the attempt and manifest', async () => {
  const { data, attempt } = await runRemoteTest([
    'screenshot "${OUT_DIR}/01-home.png"',
    'screenshot "${OUT_DIR}/02-${PAGE}.png" --normalize-status-bar',
    'screenshot',
  ]);
  expect(data.passed).toBe(1);
  expect(fs.readFileSync(path.join(attempt, 'result.txt'), 'utf8')).toContain(
    'copiedArtifacts: 01-home.png, 02-general.png, screenshot.png',
  );
  expect(fs.readFileSync(path.join(attempt, '01-home.png'), 'utf8')).toBe('image 1');
  expect(fs.readFileSync(path.join(attempt, '02-general.png'), 'utf8')).toBe('image 2');
  expect(fs.readFileSync(path.join(attempt, 'screenshot.png'), 'utf8')).toBe('image 3');
});

test.each([false, true])(
  'remote test retains repeated paths after failure (proxy admission: %s)',
  async (publicNetworkOnly) => {
    const { data, attempt, clientAttempt, clientRoot, shots, dispatch, request } =
      await runRemoteTest(
        ['screenshot "${OUT_DIR}/step.png"', 'screenshot "${OUT_DIR}/step.png"', 'open "Demo"'],
        publicNetworkOnly,
      );
    expect(data.failed).toBe(1);
    expect(fs.readFileSync(path.join(attempt, 'step.png'), 'utf8')).toBe('image 1');
    expect(fs.readFileSync(path.join(attempt, 'step-2.png'), 'utf8')).toBe('image 2');
    expect(data.failures).toMatchObject([
      {
        error: {
          details: {
            artifactPaths: [
              path.join(clientAttempt, 'step.png'),
              path.join(clientAttempt, 'step-2.png'),
            ],
          },
        },
      },
    ]);
    let artifactId: string | undefined;
    try {
      await withHttp(
        async (req) => {
          expect(Boolean(req.internal?.publicNetworkOnly)).toBe(publicNetworkOnly);
          const response = await dispatch(req);
          const data = expectOkData(response);
          const archive = data.artifacts?.[0];
          if (!archive?.path) throw new Error('Missing test archive');
          artifactId = trackDownloadableArtifact({
            artifactPath: archive.path,
            owner: { tenantId: undefined, leaseVerifier: null },
            artifactType: 'test-artifacts',
          });
          return { ok: true, data: { ...data, artifacts: [{ ...archive, artifactId }] } };
        },
        async (post, baseUrl) => {
          const remote = successfulData(await post(request, publicNetworkOnly));
          expect(remote.failed).toBe(1);
          const artifactId = remote.artifacts?.[0]?.artifactId;
          if (!artifactId) throw new Error('Missing download ID');
          const response = await fetch(`${baseUrl}/artifacts/${artifactId}`, {
            headers: { authorization: 'Bearer test-token' },
          });
          expect(response.status).toBe(200);
          const archivePath = path.join(mkdtempForTestSync('suite-download-'), 'suite.tar.gz');
          fs.writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
          await extractArchiveSafely({ archivePath, outputRoot: clientRoot, type: 'tgz' });
          const [invocation] = fs.readdirSync(clientRoot);
          if (!invocation) throw new Error('Missing extracted suite');
          const downloadedAttempt = path.join(clientRoot, invocation, 'walk.ad', 'attempt-1');
          expect(fs.readFileSync(path.join(downloadedAttempt, 'step.png'), 'utf8')).toBe('image 3');
          expect(fs.readFileSync(path.join(downloadedAttempt, 'step-2.png'), 'utf8')).toBe(
            'image 4',
          );
          expect(remote.failures).toMatchObject([
            {
              error: {
                details: {
                  artifactPaths: [
                    path.join(downloadedAttempt, 'step.png'),
                    path.join(downloadedAttempt, 'step-2.png'),
                  ],
                },
              },
            },
          ]);
          expect(fs.existsSync(shots)).toBe(false);
        },
      );
    } finally {
      if (artifactId) cleanupDownloadableArtifact(artifactId);
    }
  },
);

test('remote screenshot copies preserve the manifest and fall back for unusable names', async () => {
  const longName = `${'x'.repeat(251)}.png`;
  const { data, attempt } = await runRemoteTest([
    'screenshot "shots/result.txt"',
    'screenshot "shots/CON.png"',
    `screenshot "shots/${longName}"`,
    `screenshot "other/${longName}"`,
  ]);
  expect(data.passed).toBe(1);
  expect(fs.readFileSync(path.join(attempt, 'result.txt'), 'utf8')).toContain('status: passed');
  expect(fs.readFileSync(path.join(attempt, 'result-2.txt'), 'utf8')).toBe('image 1');
  expect(fs.readFileSync(path.join(attempt, 'screenshot.png'), 'utf8')).toBe('image 2');
  expect(fs.readFileSync(path.join(attempt, longName), 'utf8')).toBe('image 3');
  expect(fs.readFileSync(path.join(attempt, 'screenshot-2.png'), 'utf8')).toBe('image 4');
});

test('remote screenshot names stay distinct on case-insensitive clients', async () => {
  const { attempt } = await runRemoteTest([
    'screenshot "shots/REPLAY.ad"',
    'screenshot "shots/Page.png"',
    'screenshot "shots/page.png"',
    'screenshot "shots/σ.png"',
    'screenshot "shots/ς.png"',
  ]);
  expect(fs.readFileSync(path.join(attempt, 'replay.ad'), 'utf8')).toContain('context platform');
  expect(fs.readFileSync(path.join(attempt, 'REPLAY-2.ad'), 'utf8')).toBe('image 1');
  expect(fs.readFileSync(path.join(attempt, 'Page.png'), 'utf8')).toBe('image 2');
  expect(fs.readFileSync(path.join(attempt, 'page-2.png'), 'utf8')).toBe('image 3');
  expect(fs.readFileSync(path.join(attempt, 'σ.png'), 'utf8')).toBe('image 4');
  expect(fs.readFileSync(path.join(attempt, 'ς-2.png'), 'utf8')).toBe('image 5');
});
