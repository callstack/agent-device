import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { errorResponse } from '@agent-device/kernel/contracts';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { expectOkData, makeSessionStore } from './session-test-suite.fixtures.ts';

async function runRemoteTest(steps: string[]) {
  const root = mkdtempForTestSync('agent-device-suite-screenshots-');
  const script = path.join(root, 'walk.ad');
  const shots = path.join(root, 'shots');
  const clientRoot = path.join(root, 'client');
  fs.writeFileSync(script, ['context platform=android', ...steps, ''].join('\n'));
  let capture = 0;
  const response = await handleSessionCommands({
    host: createTestHostEnvironment({ cwd: root }),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    sessionStore: makeSessionStore(),
    sessionName: 'suite',
    logPath: path.join(root, 'daemon.log'),
    req: {
      token: 'fixture',
      session: 'suite',
      command: 'test',
      positionals: [script],
      flags: { replayEnv: [`OUT_DIR=${shots}`, 'PAGE=general'], retries: 0 },
      meta: { cwd: root, clientArtifactPaths: { artifactsDir: clientRoot } },
      internal: { publicNetworkOnly: true },
    },
    invoke: async (req) => {
      if (req.command !== 'screenshot') return errorResponse('COMMAND_FAILED', 'step failed');
      const directory = path.join(root, `capture-${++capture}`);
      fs.mkdirSync(directory);
      const file = path.join(directory, 'screenshot.png');
      fs.writeFileSync(file, `image ${capture}`);
      return { ok: true, data: { path: file } };
    },
  });
  const data = expectOkData(response);
  const archive = data.artifacts?.[0]?.path;
  if (!archive) throw new Error('Missing test archive');
  const attempt = path.join(archive, 'walk.ad', 'attempt-1');
  expect(fs.existsSync(shots)).toBe(false);
  const clientAttempt = path.join(clientRoot, path.basename(archive), 'walk.ad', 'attempt-1');
  return { data, attempt, clientAttempt };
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

test('remote test reports the retained filenames after a later step fails', async () => {
  const { data, attempt, clientAttempt } = await runRemoteTest([
    'screenshot "first/step.png"',
    'screenshot "second/step.png"',
    'open "Demo"',
  ]);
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
});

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
