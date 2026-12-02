/**
 * #2663 PR A: the suite command must forward the request-private trust bit to every nested replay.
 * If only the suite handler maps the bit, each Maestro attempt would reconstruct it as trusted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { SessionStore } from '../../../core/session-store.ts';
import {
  createReplaySession,
  replayDaemonDependencies,
} from '../../handlers/session-replay-command.ts';
import { runReplayTestCommand } from '@agent-device/replay-port/test-command';
import type { ReplayCommand, ReplayTestCommand } from '@agent-device/replay-port/command-types';
import { replayScriptSourceBundleFor } from '../../../__tests__/support/replay-script-source-fixture.ts';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonInvokeFn, DaemonRequest } from '../../../core/daemon-request.ts';

const capturedCommands: ReplayCommand[] = [];

vi.mock('@agent-device/replay-port/native-command', () => ({
  runReplayCommand: async (command: ReplayCommand) => {
    capturedCommands.push(command);
    return { ok: true as const, data: { replayed: 1 } };
  },
}));

beforeEach(() => {
  capturedCommands.length = 0;
});

async function forwardedCommands(publicNetworkOnly?: true): Promise<readonly ReplayCommand[]> {
  const root = mkdtempForTestSync('agent-device-test-command-trust-');
  const scriptPath = path.join(root, 'flow.ad');
  fs.writeFileSync(scriptPath, 'context platform=ios\nopen "Demo"\n');
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  const req: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'test',
    positionals: [scriptPath],
    flags: {
      platform: 'ios',
      replayScriptSources: [replayScriptSourceBundleFor(scriptPath)],
    },
    meta: { cwd: root, requestId: 'test-command-trust' },
  };
  const command: ReplayTestCommand = {
    commitArtifact: (artifact) => artifact,
    request: req,
    host: sessionStore.host,
    session: createReplaySession('default', path.join(root, 'daemon.log'), sessionStore),
    createSession: (sessionName, logPath) =>
      createReplaySession(sessionName, logPath, sessionStore),
    invoke: (async () => ({ ok: true as const, data: {} })) as DaemonInvokeFn,
    dependencies: replayDaemonDependencies,
    runAttempt: async (_name, _requestId, task) => await task(),
    cleanupSession: async () => {},
    ...(publicNetworkOnly === undefined ? {} : { publicNetworkOnly }),
  };

  const response = await runReplayTestCommand(command);
  expect(response.ok).toBe(true);
  return capturedCommands;
}

test('test command forwards untrusted replay trust to each attempt', async () => {
  const commands = await forwardedCommands(true);
  expect(commands).toHaveLength(1);
  expect(commands[0]?.publicNetworkOnly).toBe(true);
});

test('test command forwards trusted replay trust to each attempt', async () => {
  const commands = await forwardedCommands();
  expect(commands).toHaveLength(1);
  expect(commands[0]?.publicNetworkOnly).toBeUndefined();
});
