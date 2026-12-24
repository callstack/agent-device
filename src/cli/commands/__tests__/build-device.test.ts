import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createAgentDeviceClient } from '@agent-device/client';
import type { BuildSupport } from '@agent-device/plugins/contract';
import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import { withCapturedStderrAsync, withCapturedStdoutAsync } from '@agent-device/test-kit';
import {
  hashRemoteConfigFile,
  readRemoteConnectionState,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import {
  cloudEnv,
  connectArgs,
  locationOf,
  proxyFrontDevice,
  stubCloudApi,
  withLeaseAllocation,
} from '../../../__tests__/cli-cloud-session.fixtures.ts';
import { proxyWorkspace } from '../../../__tests__/remote-connection.fixtures.ts';
import { runCli } from '../../../cli.ts';
import { sendBuild } from '../build.ts';
import {
  approval,
  approvalArgs,
  artifact,
  device,
  fakeBuilder,
  fakeDevice,
  id,
} from './build.fixtures.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const unnamed = approvalArgs.slice(0, approvalArgs.indexOf('--session'));
const pair = [device, { ...device, id: 'sim2' }];

test.each([
  'empty',
  'UNSUPPORTED_PLATFORM',
  'TOOL_MISSING',
  'COMMAND_FAILED',
  'phones',
  'tv',
  'stopped',
])('keeps the download with no selected device (%s)', async (code) => {
  const json = code !== 'stopped';
  let root = '';
  const host = fakeBuilder(async ({ outDir }, ctx) => {
    root = path.dirname(outDir);
    ctx.started({ id: 'job' });
    ctx.ended();
    return artifact(outDir);
  });
  const sendToDaemon: AgentDeviceDaemonTransport = async ({ command }) => {
    const details = code === 'COMMAND_FAILED' ? { reason: 'xcrun-tool-not-found' } : {};
    if (command === 'capabilities') {
      if (code === 'stopped')
        return { ok: true, data: { device: { ...device, booted: false }, availableCommands: [] } };
      if (code === 'phones' || code === 'tv')
        return { ok: false, error: { code: 'AMBIGUOUS_MATCH', message: 'fixture' } };
      return {
        ok: false,
        error: { code: code === 'empty' ? 'DEVICE_NOT_FOUND' : code, message: 'fixture', details },
      };
    }
    expect(command).toBe('devices');
    if (code === 'empty') return { ok: true, data: { devices: [] } };
    if (code === 'phones')
      return { ok: true, data: { devices: pair.map((d) => ({ ...d, kind: 'device' })) } };
    if (code === 'tv')
      return {
        ok: true,
        data: { devices: pair.map((d) => ({ ...d, target: 'tv', appleOs: 'tvos' })) },
      };
    if (code === 'stopped') return { ok: true, data: { devices: [{ ...device, booted: false }] } };
    return { ok: false, error: { code, message: 'fixture', details } };
  };
  try {
    const log = await withCapturedStderrAsync(async () => {
      const text = await withCapturedStdoutAsync(() =>
        runCli(json ? [...unnamed, '--json'] : unnamed, { sendToDaemon }, host),
      );
      const file = path.join(root, 'app.tar.gz');
      expect(fs.readFileSync(file, 'utf8')).toBe('download');
      expect(fs.readdirSync(root)).toEqual(['app.tar.gz']);
      const installCommand = 'agent-device install ' + file + ' --platform ios';
      if (!json) {
        expect(text).toContain('not installed or opened');
        expect(text).toContain('Add --session <name>');
        expect(text).toContain(installCommand);
        return;
      }
      const { data } = JSON.parse(text);
      expect(data).toMatchObject({
        stage: 'built',
        artifactPath: file,
        installCommand,
        timings: [{ stage: 'staging' }],
      });
      for (const key of ['session', 'udid', 'bundleId']) expect(data).not.toHaveProperty(key);
    });
    if (code === 'COMMAND_FAILED') expect(log).toContain('tools are unavailable');
    if (code === 'stopped') expect(log).toContain('No iPhone or iPad simulator is booted');
    expect(log).toMatch(/Will save the app without installing it.*\nBuild .*\nJob job/);
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uses an open simulator from a custom set even when the default inventory is empty', async () => {
  const { deviceTransport, calls } = fakeDevice('auto');
  const host = fakeBuilder(async ({ outDir }, ctx) => {
    ctx.started({ id: 'job' });
    ctx.ended();
    return artifact(outDir);
  });
  await withCapturedStderrAsync(async () => {
    const text = await withCapturedStdoutAsync(() =>
      runCli([...unnamed, '--json'], { sendToDaemon: deviceTransport }, host),
    );
    expect(JSON.parse(text).data.stage).toBe('confirmed');
  });
  expect(calls).toEqual(['capabilities', 'install', 'open', 'prepare', 'appstate']);
});

test.each([
  { session: 'demo' },
  { serial: 'sim' },
  { target: 'tv' as const },
  { code: 'unavailable' },
  { udid: 'sim' },
  { remoteConfig: 'profile' },
  { leaseId: 'lease' },
  { code: 'COMMAND_FAILED' },
  { code: 'AMBIGUOUS_MATCH' },
])(
  'refuses a missing target or uncertain selection before upload %j',
  async ({ code = 'DEVICE_NOT_FOUND', ...target }) => {
    const run = vi.fn(async () => ({ artifactPath: 'unused' }));
    const calls: string[] = [];
    const client = createAgentDeviceClient(
      {},
      {
        transport: async ({ command, flags }) => {
          calls.push(command);
          if (command === 'devices')
            return { ok: true, data: { devices: code === 'AMBIGUOUS_MATCH' ? pair : [] } };
          if (code === 'unavailable') return { ok: true, data: { device, availableCommands: [] } };
          if (target.serial && flags?.serial !== target.serial)
            return {
              ok: true,
              data: { device, availableCommands: ['install', 'open', 'snapshot'] },
            };
          return { ok: false, error: { code, message: 'fixture' } };
        },
      },
    );
    const flags = { ...approval, session: undefined, udid: undefined, ...target };
    await expect(sendBuild(fakeBuilder(run), flags, client)).rejects.toHaveProperty(
      'details.reason',
      'build_device_unavailable',
    );
    if (code === 'COMMAND_FAILED') expect(calls).toEqual(['capabilities']);
    expect(run).not.toHaveBeenCalled();
  },
);

const expiredLease = {
  ok: false,
  error: { code: 'UNAUTHORIZED', message: 'Expired', details: { reason: 'LEASE_EXPIRED' } },
} as const;

test.each(['expired lease', 'after close', 'ended booking', 'preview'])(
  'build on a saved cloud session with %s',
  async (scenario) => {
    const builder = vi.fn<BuildSupport['run']>(async ({ outDir }, ctx) => {
      ctx.started({ id: 'job' });
      ctx.ended();
      return artifact(outDir);
    });
    const host = fakeBuilder(builder);
    const env = { ...host.env, ...cloudEnv() };
    const broker = stubCloudApi(proxyFrontDevice);
    const connection = { env, sendToDaemon: withLeaseAllocation() };
    const connected = await runCliCapture(connectArgs, connection);
    expect(connected.code, connected.stdout).toBeNull();
    if (scenario === 'after close') {
      const closed = await runCliCapture(['close', '--json'], connection);
      expect(closed.code, closed.stdout).toBeNull();
      expect(readRemoteConnectionState(locationOf(env))?.leaseId).toBeUndefined();
    }
    const savedKey = readRemoteConnectionState(locationOf(env))?.deviceKey;
    broker.mockClear();
    const expiresAt = Date.now() + 60_000;
    const elapsed = scenario === 'ended booking' ? 3_700_000 : 75_000;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + elapsed);
    const front = withLeaseAllocation(({ command, flags, positionals }) => {
      const sim = { ...device, id: flags?.udid };
      if (command === 'capabilities')
        return {
          ok: true,
          data: { device: sim, availableCommands: ['install', 'open', 'snapshot'] },
        };
      if (command === 'install')
        return {
          ok: true,
          data: { platform: 'ios', app: id, appPath: positionals?.at(-1), bundleId: id },
        };
      if (command === 'open')
        return {
          ok: true,
          data: { ...sim, device: sim.name, appBundleId: id, snapshot: { nodes: [] } },
        };
      throw new Error(command);
    });
    let active = Date.now() < expiresAt;
    const args = scenario === 'preview' ? ['build'] : unnamed;
    const result = await runCliCapture([...args, '--json'], {
      env,
      cwd: host.cwd,
      sendToDaemon: async (req) => {
        if (req.command === 'lease_allocate') active = true;
        if (req.command === 'lease_heartbeat' && !active) return expiredLease;
        if (!active)
          return {
            ok: false,
            error: {
              code: 'UNSUPPORTED_PLATFORM',
              message: 'Apple tools are only available on macOS',
            },
          };
        return front(req);
      },
    });
    expect(broker.mock.calls.map(([url]) => url.pathname)).not.toContain('/v1/sessions');
    if (scenario === 'expired lease' || scenario === 'after close') {
      expect(result.code, result.stdout).toBeNull();
      expect(JSON.parse(result.stdout).data.stage).toBe('opened');
      const commands = result.calls.map((call) => call.command);
      const restore =
        scenario === 'after close' ? ['lease_allocate'] : ['lease_heartbeat', 'lease_allocate'];
      expect(commands.slice(0, restore.length)).toEqual(restore);
      expect(commands.indexOf('capabilities')).toBeGreaterThanOrEqual(restore.length);
      expect(savedKey).toBeTruthy();
      expect(result.calls.find((call) => call.command === 'lease_allocate')?.meta?.deviceKey).toBe(
        savedKey,
      );
      expect(builder).toHaveBeenCalledOnce();
    } else {
      expect(result.calls).toEqual([]);
      expect(builder).not.toHaveBeenCalled();
      if (scenario === 'ended booking')
        expect(JSON.parse(result.stdout).error.details.reason).toBe('cloud_session_ended');
      else expect(result.code, result.stdout).toBeNull();
    }
  },
);

test.each(['ios:mobile:sim', undefined])(
  'an expired proxy lease can only be restored with its saved key (%s)',
  async (deviceKey) => {
    const { flags } = proxyWorkspace('build-proxy-', { leaseId: 'a'.repeat(32), deviceKey });
    const run = vi.fn(async () => ({ artifactPath: 'unused' }));
    const { cwd, env } = fakeBuilder(run);
    const result = await runCliCapture([...unnamed, '--session', flags.session, '--json'], {
      cwd,
      env: {
        ...env,
        AGENT_DEVICE_STATE_DIR: flags.stateDir,
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'fixture',
      },
      sendToDaemon: async ({ command }) => {
        if (command === 'lease_heartbeat') return expiredLease;
        return { ok: false, error: { code: 'DEVICE_NOT_FOUND', message: 'Unavailable' } };
      },
    });
    expect(
      result.calls.map((c) => c.command),
      result.stdout,
    ).toEqual(deviceKey ? ['lease_heartbeat', 'lease_allocate'] : []);
    if (deviceKey) expect(result.calls[1]?.meta?.deviceKey).toBe(deviceKey);
    else expect(JSON.parse(result.stdout).error.code).toBe('INVALID_ARGS');
    expect(run).not.toHaveBeenCalled();
  },
);

test.each([
  ['saved', 'DEVICE_NOT_FOUND'],
  ['session', 'DEVICE_NOT_FOUND'],
  ['session', 'AMBIGUOUS_MATCH'],
  ['session', 'TOOL_MISSING'],
  ['session', 'UNSUPPORTED_PLATFORM'],
  ['direct', 'DEVICE_NOT_FOUND'],
  ['daemon', 'DEVICE_NOT_FOUND'],
] as const)('the CLI honors a %s connection on %s', async (source, code) => {
  const run = vi.fn(async () => ({ artifactPath: 'unused' }));
  const { cwd, env } = fakeBuilder(run);
  const stateDir = path.join(cwd, '.git', 'state');
  const remoteConfigPath = path.join(cwd, '.git', 'remote.json');
  const daemonBaseUrl = 'https://daemon.example.test';
  if (source === 'saved' || source === 'direct') {
    fs.writeFileSync(remoteConfigPath, JSON.stringify({ daemonBaseUrl }));
    const now = new Date().toISOString();
    writeRemoteConnectionState({
      stateDir,
      state: {
        version: 1,
        session: source === 'direct' ? 'demo' : 'default',
        remoteConfigPath,
        remoteConfigHash: hashRemoteConfigFile(remoteConfigPath),
        tenant: 'test',
        runId: 'demo',
        ...(source === 'direct'
          ? { leaseProvider: 'limrun', deviceKey: 'ios:mobile:sim', platform: 'ios' as const }
          : {}),
        connectedAt: now,
        updatedAt: now,
      },
    });
  }
  const override =
    source === 'session' || source === 'direct'
      ? { AGENT_DEVICE_SESSION: 'demo' }
      : source === 'daemon'
        ? { AGENT_DEVICE_DAEMON_BASE_URL: daemonBaseUrl }
        : {};
  const result = await runCliCapture([...unnamed, '--state-dir', stateDir, '--json'], {
    cwd,
    env: {
      ...env,
      ...override,
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: source === 'direct' ? 'fixture' : undefined,
    },
    defaultResponse: {
      ok: false,
      error: {
        code,
        message:
          code === 'UNSUPPORTED_PLATFORM' ? 'Apple tools are only available on macOS' : 'fixture',
      },
    },
  });
  if (code === 'UNSUPPORTED_PLATFORM')
    expect(result.stdout).toContain('Apple tools are only available on macOS');
  expect(
    result.calls.map((c) => c.command),
    result.stdout,
  ).toEqual(['capabilities']);
  const { details, hint } = JSON.parse(result.stdout).error;
  expect(details.reason).toBe('build_device_unavailable');
  if (source !== 'daemon')
    expect(hint).toMatch(
      /omit --session, unset AGENT_DEVICE_SESSION, and remove any session default from the agent-device config in use\. If a saved connection supplies the session, disconnect that connection first\./,
    );
  else expect(hint).not.toContain('omit --session');
  expect(run).not.toHaveBeenCalled();
});

test('keeps a device-free download returned during the cancellation grace period', async () => {
  let root = '';
  const host = fakeBuilder(async ({ outDir }, ctx) => {
    root = path.dirname(outDir);
    ctx.started({ id: 'job' });
    const output = artifact(outDir);
    process.listeners('SIGINT').at(-1)!('SIGINT');
    ctx.ended();
    return output;
  });
  const client = createAgentDeviceClient(
    {},
    {
      transport: async ({ command }) =>
        command === 'devices'
          ? { ok: true, data: { devices: [] } }
          : { ok: false, error: { code: 'DEVICE_NOT_FOUND', message: 'fixture' } },
    },
  );
  try {
    await withCapturedStderrAsync(async () => {
      const flags = { ...approval, session: undefined, udid: undefined };
      const failure = await sendBuild(host, flags, client).catch((error) => error);
      const file = path.join(root, 'app.tar.gz');
      expect(failure).toMatchObject({
        details: {
          reason: 'build_canceled',
          artifactPath: file,
          hint: 'agent-device install ' + file + ' --platform ios',
        },
      });
      expect(fs.readFileSync(file, 'utf8')).toBe('download');
    });
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
});
