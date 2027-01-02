import { vi } from 'vitest';
import type { PluginCandidate } from '@agent-device/plugins/registry';
import * as store from '@agent-device/plugins/store';
import type { BuildSupport } from '@agent-device/plugins/contract';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { runCmdSync } from '@agent-device/host-kit/command';
import { withBuildSource } from '../build-source.ts';
import { parseArgs } from '../../parser/args.ts';
import { createAgentDeviceClient } from '@agent-device/client';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function buildRepository() {
  const cwd = mkdtempForTestSync('build-repo-');
  const home = path.join(cwd, '.git');
  const env = { PATH: process.env.PATH, HOME: home, AGENT_DEVICE_HOME: home };
  return { cwd, env };
}

export function checkout(files: Record<string, string> = {}) {
  const host = buildRepository();
  const { cwd } = host;
  const git = (...args: string[]) => runCmdSync('git', args, host);
  const write = (file: string, data: string) => fs.writeFileSync(path.join(cwd, file), data);
  git('init', '-q');
  for (const [name, bytes] of Object.entries(files)) write(name, bytes);
  git('add', '-f', '.');
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  git(...author, 'commit', '--allow-empty', '-qm', 'initial');
  const controller = new AbortController();
  const preview = (extra: string[] = []) =>
    withBuildSource(host, extra, controller.signal, async (data) => data);
  return { host, git, write, preview, controller, cwd };
}

export function fakeBuilder(
  run?: BuildSupport['run'] | BuildSupport,
  name = 'fake',
  ...plugins: PluginCandidate[]
) {
  const provider = {
    kind: 'provider',
    provider: name,
    credentials: { variables: [] },
    build: typeof run === 'function' ? { run } : run,
    setup: () => assert.fail('device setup'),
  };
  vi.spyOn(store, 'storePluginCandidates').mockResolvedValue([
    ...plugins,
    { source: 'store', load: () => ({ apiVersion: 3, contributes: [provider] }) },
  ]);
  return buildHost();
}

// The suite owns the template's lifetime. Each caller mutates its own Git index and home.
let template: string | undefined;
export function buildHost() {
  template ??= checkout({ app: 'source', '.env': 'omitted' }).cwd;
  const host = buildRepository();
  fs.cpSync(template, host.cwd, { recursive: true });
  return { ...host, env: { ...host.env, FIXTURE: 'fixture-value', DEVICE: 'unrelated' } };
}

export const approvalArgs =
  'build --builder fake --platform ios --max-build-minutes 5 --build-key-env FIXTURE --send-source --session demo --udid sim'.split(
    ' ',
  );
export const approval = parseArgs(approvalArgs).flags;

export const id = 'org.example.Demo';
export const device = {
  platform: 'ios',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  id: 'sim',
  booted: true,
};

const bookingEnded = {
  code: 'COMMAND_FAILED',
  message: 'The cloud session has ended.',
  details: { reason: 'cloud_session_ended' },
} as const;

function openReply(scenario: string) {
  const snapshot = { nodes: [], targetActivation: scenario === 'activation' || undefined };
  return {
    ...device,
    device: device.name,
    appBundleId: scenario === 'wrong open' ? 'other' : id,
    snapshot: scenario === 'missing snapshot' ? undefined : snapshot,
    initialSnapshotError:
      scenario === 'snapshot ended'
        ? {
            code: 'SESSION_NOT_FOUND',
            message: 'Session gone',
            details: { reason: 'provider-session-gone' },
          }
        : scenario === 'capture'
          ? { code: 'COMMAND_FAILED', message: 'capture' }
          : undefined,
  };
}

function capabilitiesReply(scenario: string) {
  if (scenario === 'missing') throw new Error('device missing');
  return {
    device: {
      ...device,
      booted: scenario !== 'stopped',
      kind: scenario === 'physical' ? 'device' : 'simulator',
    },
    availableCommands: ['install', 'open', 'snapshot', 'prepare'].filter(
      (cmd) => scenario !== 'no ' + cmd,
    ),
  };
}

function stateReply(scenario: string, prepared: boolean) {
  return {
    platform: 'ios',
    appBundleId: scenario === 'other app' ? 'other' : id,
    source: prepared && scenario !== 'session' ? 'runner' : 'session',
    state: scenario === 'background' ? 'runningBackground' : 'runningForeground',
  };
}

function installReply(scenario: string, appPath: string | undefined): DaemonResponse {
  assert.equal(fs.readFileSync(appPath!, 'utf8'), 'download');
  if (scenario === 'install') throw new Error('install refused');
  if (scenario === 'booking ended') return { ok: false, error: bookingEnded };
  if (scenario === 'lease ended')
    return {
      ok: false,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Lease is not active',
        details: { reason: 'LEASE_EXPIRED' },
      },
    };
  return { ok: true, data: { platform: 'ios', app: id, appPath, bundleId: id } };
}

export function fakeDevice(scenario = '', controller = new AbortController()) {
  const calls: string[] = [];
  const deviceTransport: AgentDeviceDaemonTransport = async (request) => {
    const { command, positionals, session, flags } = request;
    calls.push(command);
    const auto = scenario === 'auto';
    assert.equal(session, auto ? 'default' : 'demo');
    assert.equal(
      flags?.udid,
      auto && ['devices', 'capabilities'].includes(command) ? undefined : 'sim',
    );
    const ok = (data: Record<string, unknown>) => ({ ok: true as const, data });
    if (command === 'devices') return ok({ devices: [] });
    if (command === 'capabilities') return ok(capabilitiesReply(scenario));
    if (scenario === `cancel ${command}`) {
      controller.abort();
      throw controller.signal.reason;
    }
    if (command === 'install') return installReply(scenario, positionals?.at(-1));
    if (command === 'open') {
      assert.equal(positionals?.[0], id);
      assert.equal(flags?.postGestureStabilization, false);
      return ok(openReply(scenario));
    }
    if (command === 'prepare') {
      if (scenario === 'prepare') throw new Error('runner unavailable');
      assert.equal(positionals?.[0], 'ios-runner');
      return ok({ action: 'ios-runner', deviceId: device.id });
    }
    assert.equal(command, 'appstate');
    return ok(stateReply(scenario, calls.includes('prepare')));
  };
  return {
    calls,
    deviceTransport,
    client: createAgentDeviceClient({}, { transport: deviceTransport }),
  };
}

export function artifact(outDir: string) {
  const artifactPath = path.join(outDir, 'app.tar.gz');
  fs.writeFileSync(artifactPath, 'download');
  return { artifactPath };
}

export function fakeLease(scenario: string) {
  const leaseId = scenario === 'local' ? undefined : 'a'.repeat(32);
  const { deviceTransport, calls } = fakeDevice(scenario === 'lost' ? 'lease ended' : '');
  const beats: number[] = [];
  const scopes: unknown[] = [];
  let expiresAt = 60_000;
  const transport: AgentDeviceDaemonTransport = async (request) => {
    if (request.command !== 'lease_heartbeat') return deviceTransport(request);
    const heartbeatAt = Date.now();
    beats.push(heartbeatAt);
    scopes.push(request.meta);
    if (heartbeatAt >= expiresAt || (['lost', 'refused'].includes(scenario) && beats.length === 2))
      return {
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Lease is not active',
          details: { reason: scenario === 'refused' ? 'LEASE_SCOPE_MISMATCH' : 'LEASE_NOT_FOUND' },
        },
      };
    expiresAt = heartbeatAt + 60_000;
    return {
      ok: true,
      data: {
        lease: {
          leaseId,
          tenantId: 'tenant',
          runId: 'run',
          backend: 'ios-simulator',
          heartbeatAt,
          expiresAt,
        },
      },
    };
  };
  const client = createAgentDeviceClient(
    { session: 'demo', tenant: 'tenant', runId: 'run', leaseId },
    { transport },
  );
  return { client, calls, beats, scopes, leaseId };
}
