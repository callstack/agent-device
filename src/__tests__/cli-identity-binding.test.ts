import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { makeTempWorkspace, pluginHome, selectPlugin } from '@agent-device/test-kit';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import type { DaemonRequest, DaemonResponse } from '@agent-device/daemon-client';
import { runCli } from '../cli.ts';

vi.mock('@agent-device/host-kit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/version')>()),
  // A development core never inspects a published plugin release, so the run never reaches npm.
  readVersion: () => '0.22.8-dev',
}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** A stub darwin-identity plugin whose reader answers one kernel birth. */
function identityPluginSource(): string {
  return `export default () => ({
    apiVersion: 3,
    contributes: [{
      kind: 'darwin-identity',
      createObserver: () => ({
        observe: () => ({
          status: 'found',
          errno: '',
          state: 'S',
          birth: '1797717675:293870',
          command: 'agent-device daemon',
          commandOutcome: 'read',
          commandErrno: '',
        }),
        list: () => [],
      }),
    }],
  });`;
}

const PROBE_PID = 4_242_424;

// The review's rule on the CLI route: the invocation binds the resolved reader, and every identity
// read inside the run answers from it — here a read of a pid the process table cannot name.
test.skipIf(process.platform !== 'darwin')(
  'a CLI invocation binds the installed identity plugin for its reads',
  async () => {
    const { root, project } = makeTempWorkspace();
    const home = pluginHome();
    selectPlugin(home.home, '@agent-device/darwin-identity', identityPluginSource(), {
      claims: { apiVersion: 3, darwinIdentity: true },
    });
    const stateDir = path.join(root, 'state');
    const host = {
      env: { HOME: home.home, AGENT_DEVICE_HOME: home.home, PATH: process.env.PATH },
      cwd: project,
    };
    let boundAnswer: string | null | undefined;
    const transportForHost = vi.fn(() => async (_req: Omit<DaemonRequest, 'token'>) => {
      // Inside the invocation: the plugin answers the read the process table could not.
      boundAnswer = readProcessStartTime(PROBE_PID);
      return { ok: true, data: { sessions: [] } } satisfies DaemonResponse;
    });
    try {
      await runCli(
        ['session', 'list', '--session', 'identity-binding', '--state-dir', stateDir, '--json'],
        { sendToDaemon: vi.fn(), transportForHost },
        host,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    assert.equal(boundAnswer, 'macos:1797717675:293870');
  },
);
