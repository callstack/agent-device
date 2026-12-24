import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createAgentDeviceClient } from '@agent-device/client';
import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import { withCapturedStderrAsync, withCapturedStdoutAsync } from '@agent-device/test-kit';
import {
  hashRemoteConfigFile,
  writeRemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import { runCliCapture } from '../../../__tests__/cli-capture.ts';
import { runCli } from '../../../cli.ts';
import { sendBuild } from '../build.ts';
import {
  approval,
  approvalArgs,
  artifact,
  device,
  fakeBuilder,
  fakeDevice,
} from './build.fixtures.ts';

afterEach(() => vi.restoreAllMocks());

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

test.each([
  ['saved', 'DEVICE_NOT_FOUND'],
  ['session', 'DEVICE_NOT_FOUND'],
  ['session', 'AMBIGUOUS_MATCH'],
  ['session', 'TOOL_MISSING'],
  ['daemon', 'DEVICE_NOT_FOUND'],
] as const)('an unnamed CLI invocation honors a %s connection on %s', async (source, code) => {
  const run = vi.fn(async () => ({ artifactPath: 'unused' }));
  const { cwd, env } = fakeBuilder(run);
  const stateDir = path.join(cwd, '.git', 'state');
  const remoteConfigPath = path.join(cwd, '.git', 'remote.json');
  const daemonBaseUrl = 'https://daemon.example.test';
  if (source === 'saved') {
    fs.writeFileSync(remoteConfigPath, JSON.stringify({ daemonBaseUrl }));
    const now = new Date().toISOString();
    writeRemoteConnectionState({
      stateDir,
      state: {
        version: 1,
        session: 'default',
        remoteConfigPath,
        remoteConfigHash: hashRemoteConfigFile(remoteConfigPath),
        tenant: 'test',
        runId: 'demo',
        connectedAt: now,
        updatedAt: now,
      },
    });
  }
  const override =
    source === 'session'
      ? { AGENT_DEVICE_SESSION: 'demo' }
      : source === 'daemon'
        ? { AGENT_DEVICE_DAEMON_BASE_URL: daemonBaseUrl }
        : {};
  const result = await runCliCapture([...unnamed, '--state-dir', stateDir, '--json'], {
    cwd,
    env: { ...env, ...override },
    defaultResponse: {
      ok: false,
      error: { code, message: 'fixture' },
    },
  });
  expect(result.calls.map((c) => c.command)).toEqual(['capabilities']);
  const { details, hint } = JSON.parse(result.stdout).error;
  expect(details.reason).toBe('build_device_unavailable');
  if (source === 'session' || source === 'saved')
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
