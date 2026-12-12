import { createAgentDeviceClient } from '@agent-device/client';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClientConfig } from '@agent-device/contracts/client';
import type { PluginCandidate } from '@agent-device/plugins/registry';
import type { ComposeDaemonRuntimeDeps } from '@agent-device/daemon';
import type {
  AgentDeviceHost,
  InProcessAgentDevice,
  StartAgentDeviceOptions,
} from './sdk/host-types.ts';

// Why an embedded host refuses to hand out a client that pins its runtime.
const HOST_INSTANCE_REASONS = {
  // The host could not prove its own process start time, so it cannot issue a daemon pin.
  instanceUnreadable: { reason: 'host_instance_unreadable' },
} as const satisfies ReasonTable<'host runtime'>;

/** The public SDK selects direct dispatch. The internal socket host returns a pinned connection. */
export function startAgentDevice(
  options: StartAgentDeviceOptions,
  transport: 'in-process',
): Promise<InProcessAgentDevice>;
export function startAgentDevice(options: StartAgentDeviceOptions): Promise<AgentDeviceHost>;
export async function startAgentDevice(
  options: StartAgentDeviceOptions,
  transport: 'socket' | 'in-process' = 'socket',
): Promise<AgentDeviceHost | InProcessAgentDevice> {
  const setup = prepareHost(options, transport);
  return transport === 'in-process' ? startInProcessHost(setup) : startSocketHost(setup);
}

function prepareHost(options: StartAgentDeviceOptions, transport: 'socket' | 'in-process') {
  if (typeof options?.stateDir !== 'string' || options.stateDir.trim().length === 0) {
    const entry = transport === 'in-process' ? 'startInProcessAgentDevice' : 'startAgentDevice';
    throw new AppError('INVALID_ARGS', `${entry} requires a stateDir.`, {
      hint: `Pass an explicit stateDir to ${entry}({ stateDir }).`,
    });
  }
  const sourceHost = options.host ?? captureHostEnvironment(process);
  const host = { env: { ...sourceHost.env }, cwd: sourceHost.cwd };
  const candidates: PluginCandidate[] = (options.plugins ?? []).map((plugin) => ({
    source: 'embedder',
    load: () => plugin,
  }));
  const stateDir = resolveDaemonPaths(options.stateDir, host).baseDir;
  const runtimeHost: HostEnvironment = {
    env: { ...host.env, AGENT_DEVICE_STATE_DIR: stateDir },
    cwd: host.cwd,
  };
  const clientDeps: NonNullable<Parameters<typeof createAgentDeviceClient>[1]> = { host };
  const composeDeps: ComposeDaemonRuntimeDeps = async (input) => {
    const { composeDaemonRuntimeDeps } = await import('./daemon-composition.ts');
    const deps = await composeDaemonRuntimeDeps(input, candidates);
    clientDeps.resolveReplayBackend = deps.resolveReplayBackend;
    return deps;
  };
  return { host, runtimeHost, stateDir, clientDeps, composeDeps };
}

async function startInProcessHost(
  setup: ReturnType<typeof prepareHost>,
): Promise<InProcessAgentDevice> {
  const { host, runtimeHost, stateDir, clientDeps, composeDeps } = setup;
  const { startInProcessRuntime } = await import('@agent-device/daemon');
  const runtime = await startInProcessRuntime({
    host: runtimeHost,
    stderr: { write: () => {} },
    composeDeps,
  });
  return Object.freeze<InProcessAgentDevice>({
    createClient: (config = {}) =>
      createAgentDeviceClient(
        { cwd: host.cwd, ...config, stateDir, daemonBaseUrl: '' },
        { ...clientDeps, transport: runtime.transport },
      ),
    close: () => runtime.close(),
  });
}

async function startSocketHost(setup: ReturnType<typeof prepareHost>): Promise<AgentDeviceHost> {
  const { host, runtimeHost, stateDir, clientDeps, composeDeps } = setup;
  const [{ startDaemonRuntime }, { resolveLocalDaemonCodeIdentity }] = await Promise.all([
    import('@agent-device/daemon'),
    import('@agent-device/daemon-client'),
  ]);
  const codeIdentity = await resolveLocalDaemonCodeIdentity();
  const output = { write: () => {} };
  const runtime = await startDaemonRuntime({
    host: {
      ...runtimeHost,
      env: { ...runtimeHost.env, AGENT_DEVICE_DAEMON_SERVER_MODE: 'socket' },
    },
    stdout: output,
    stderr: output,
    ownership: 'embedded',
    codeIdentity,
    composeDeps,
  });
  try {
    const identity = runtime.identity;
    if (identity.startTime === null) {
      throw new AppError('COMMAND_FAILED', 'This host cannot pin its runtime identity.', {
        reason: HOST_INSTANCE_REASONS.instanceUnreadable.reason,
        pid: identity.pid,
        hint: 'Use a detached daemon on this platform.',
      });
    }
    const clientConfig: AgentDeviceClientConfig = Object.freeze({
      stateDir,
      daemonLifecycle: 'attach',
      daemonTransport: 'socket',
      cwd: host.cwd,
      daemonBaseUrl: '',
      daemonBinding: Object.freeze({
        token: runtime.token,
        pid: identity.pid,
        processStartTime: identity.startTime,
      }),
    });
    return Object.freeze({
      client: createAgentDeviceClient(clientConfig, clientDeps),
      clientConfig,
      close: () => runtime.close(),
    });
  } catch (error) {
    // A failed client construction must not leave its runtime holding the state directory.
    await runtime.close({ cause: error }).catch(() => {});
    throw error;
  }
}
