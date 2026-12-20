import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import {
  closeLoopbackServer,
  mkdtempForTestSync,
  pluginHome,
  selectPlugin,
  skipWhenLoopbackUnavailable,
  startHttpDaemonFixture,
  type HttpDaemonFixture,
} from '@agent-device/test-kit';
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import {
  createIdentityReaderResolver,
  readRegisteredDaemon,
  resolveLocalDaemonCodeIdentity,
  withScopedIdentityReader,
  type IdentityReaderResolver,
} from '@agent-device/daemon-client';
import { stopDaemonProcess } from '@agent-device/daemon-contracts/daemon-process';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { readVersion } from '@agent-device/host-kit/version';
import { createMcpPayloadHandler } from '../server.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/command')>()),
  runCmdDetachedMonitored: vi.fn(),
}));

const actualCommand = await vi.importActual<typeof import('@agent-device/host-kit/command')>(
  '@agent-device/host-kit/command',
);

// The review's route: an MCP session that calls `devices` starts a daemon without the startup
// identity refusals, and every identity read on both sides answers from the installed plugin.
const BIRTH = '1797717675:293870';
const TOKEN = `macos:${BIRTH}`;
// The stop's daemon-command check matches the entry path a real daemon runs; the stub reader
// answers the command the addon would read from the daemon's argv.
const DAEMON_COMMAND = 'node /opt/agent-device/dist/src/internal/daemon.js';

const spawn = vi.mocked(runCmdDetachedMonitored);
let child: ReturnType<typeof runCmdDetachedMonitored> | undefined;
let http: HttpDaemonFixture | undefined;
let teardownResolver: IdentityReaderResolver | undefined;

afterEach(async () => {
  // The stop verifies the daemon's identity through the same reader that bound it, inside an
  // identity scope — as every real daemon operation runs. Outside one, the recorded plugin birth
  // would meet the process table and the stop would correctly refuse.
  if (child) {
    const stop = () =>
      stopDaemonProcess(
        { pid: child!.pid, startTime: TOKEN },
        { mode: 'graceful', termTimeoutMs: 2_000, killTimeoutMs: 2_000 },
      );
    const termination = teardownResolver
      ? await withScopedIdentityReader(teardownResolver, stop)
      : await stop();
    assert.notEqual(termination.status, 'retained', JSON.stringify(termination));
    child = undefined;
  }
  teardownResolver = undefined;
  if (http) {
    await closeLoopbackServer(http.server);
    http = undefined;
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  spawn.mockReset();
});

/** A stub darwin-identity plugin whose reader records every pid the client asked it about. */
function identityPluginSource(recordPath: string): string {
  return `import fs from 'node:fs';
export default () => ({
  apiVersion: 3,
  contributes: [{
    kind: 'darwin-identity',
    createObserver: () => ({
      observe: (pid) => {
        fs.appendFileSync(${JSON.stringify(recordPath)}, pid + '\\n');
        return {
          status: 'found',
          errno: '',
          state: 'S',
          birth: ${JSON.stringify(BIRTH)},
          command: ${JSON.stringify(DAEMON_COMMAND)},
          commandOutcome: 'read',
          commandErrno: '',
        };
      },
      list: () => [],
    }),
  }],
});`;
}

/**
 * A fixture daemon that binds the same reader the client binds, so its registration records the
 * plugin's token form: the production rule is that a daemon registers the birth its own reader
 * answers, and the client verifies it from that same reader.
 */
function pluginBoundDaemonEntry(baseDir: string, fields: Record<string, unknown>): string {
  const registrationOwner = JSON.stringify(
    import.meta.resolve('@agent-device/daemon-contracts/daemon-registration-owner'),
  );
  const processModule = JSON.stringify(import.meta.resolve('@agent-device/host-kit/process'));
  return `import { bindDaemonIdentityObserver } from ${processModule};
import { tryAcquireDaemonRegistration, DAEMON_STARTUP_EXIT_CODES } from ${registrationOwner};

bindDaemonIdentityObserver({
  observe: () => ({
    status: 'found',
    errno: '',
    state: 'S',
    birth: ${JSON.stringify(BIRTH)},
    command: ${JSON.stringify(DAEMON_COMMAND)},
    commandOutcome: 'read',
    commandErrno: '',
  }),
  list: () => [],
});

const paths = ${JSON.stringify(resolveDaemonPaths(baseDir))};
const acquired = await tryAcquireDaemonRegistration(paths);
if (acquired.status !== 'acquired') process.exit(DAEMON_STARTUP_EXIT_CODES[acquired.status]);
acquired.owner.publish(${JSON.stringify(fields)});
process.on('SIGTERM', async () => {
  await acquired.owner.finish();
  process.exit(0);
});
setInterval(() => {}, 1000);
`;
}

test.skipIf(process.platform !== 'darwin')(
  'an MCP tool call starts its daemon with the installed identity plugin answering',
  async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const stateDir = mkdtempForTestSync('mcp-identity-startup-');
    const paths = resolveDaemonPaths(stateDir);
    http = await startHttpDaemonFixture({ devices: [] });
    const home = pluginHome();
    const recordPath = path.join(mkdtempForTestSync('mcp-identity-record-'), 'observed-pids');
    selectPlugin(home.home, '@agent-device/darwin-identity', identityPluginSource(recordPath), {
      claims: { apiVersion: 3, darwinIdentity: true },
    });
    vi.stubEnv('AGENT_DEVICE_HOME', home.home);
    vi.stubEnv('AGENT_DEVICE_STATE_DIR', stateDir);
    // The teardown stop runs in its own identity scope over this same stub home: the resolver
    // captures the stubbed environment now, before the afterEach un-stubs it.
    teardownResolver = createIdentityReaderResolver(captureHostEnvironment(process));

    // The launch seam answers with the fixture child: a real registration owner under the
    // plugin's token form, advertising the loopback stand-in for the request.
    const identity = await resolveLocalDaemonCodeIdentity();
    const entry = path.join(stateDir, 'plugin-bound-daemon.mjs');
    fs.writeFileSync(
      entry,
      pluginBoundDaemonEntry(stateDir, {
        httpPort: http.port,
        token: 'local-secret',
        version: readVersion(),
        ...(identity.origin === 'checkout'
          ? { codeOrigin: 'checkout', codeSignature: identity.codeSignature }
          : { codeOrigin: 'installed' }),
      }),
      'utf8',
    );
    spawn.mockImplementation((_command, _args, options) => {
      child = actualCommand.runCmdDetachedMonitored(
        process.execPath,
        ['--experimental-strip-types', entry],
        options,
      );
      return child;
    });

    const result = (await createMcpPayloadHandler({ structured: false })({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'devices', arguments: {} },
    })) as { result?: { isError?: boolean; structuredContent?: unknown } } | null;

    assert.equal(result?.result?.isError, false, JSON.stringify(result));
    assert.deepEqual(
      http.rpcRequests.map((rpc) => rpc.params?.command),
      ['devices'],
    );
    // The launch went through the plugin's reader: the daemon's own pid was asked of it, so the
    // client verified the launch from the reader the daemon registered with, not from `ps`.
    const info = await readRegisteredDaemon(paths);
    assert.ok(info, 'the daemon registered');
    assert.equal(info.processStartTime, TOKEN, 'the registration carries the plugin token form');
    const asked = fs
      .readFileSync(recordPath, 'utf8')
      .split('\n')
      .map((line) => Number(line));
    assert.ok(asked.includes(info.pid), `the reader answered the daemon's pid: ${asked}`);
  },
);
