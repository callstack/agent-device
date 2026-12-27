import { onTestFinished } from 'vitest';
import { startDaemonRuntime, type DaemonRuntimeController } from '@agent-device/daemon';
import type { DaemonResponse } from '@agent-device/daemon-client';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { bindHostedDaemon } from '../cli/connection/cloud-attachment.ts';
import { readCloudConnection } from '../cli/connection/cloud-connection-record.ts';
import { hostedPluginDaemonDir } from '../cli/connection/cloud-plugin-attachment.ts';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import type { CapturedDaemonRequest } from './cli-capture.ts';
import { type cloudEnv, locationOf } from './cli-cloud-session.fixtures.ts';

const realFetch = globalThis.fetch;

/**
 * Serves each CLI daemon request from a real attachment daemon, started on the first request for
 * the generation connect staged, as the CLI's own daemon launch would.
 */
export function attachmentDaemon(env: ReturnType<typeof cloudEnv>) {
  const location = locationOf(env);
  let runtime: DaemonRuntimeController | undefined;
  onTestFinished(async () => {
    await runtime?.close();
  });
  return async (request: CapturedDaemonRequest): Promise<DaemonResponse> => {
    if (!runtime) {
      const generation = readCloudConnection(location)!.generation;
      const stateDir = hostedPluginDaemonDir(location, { generation });
      const host = createTestHostEnvironment({
        env: {
          ...env,
          AGENT_DEVICE_CLOUD_API_KEY: undefined,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_HOSTED_ATTACHMENT: JSON.stringify({ ...location, generation }),
        },
      });
      runtime = await startDaemonRuntime({
        host,
        bindAttachment: async (directory) => bindHostedDaemon(host, directory),
        ownership: 'embedded',
        composeDeps: createDaemonRuntimeDeps,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
    }
    return await postToDaemon(runtime, request);
  };
}

/** Sends one captured CLI request to a running HTTP daemon and reads its answer as the client does. */
export async function postToDaemon(
  runtime: DaemonRuntimeController,
  request: CapturedDaemonRequest,
): Promise<DaemonResponse> {
  const reply = await realFetch(`http://127.0.0.1:${runtime.httpPort}/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: String(request.meta?.requestId ?? 'probe'),
      method: 'agent_device.command',
      params: request,
    }),
  });
  const body = (await reply.json()) as {
    result?: DaemonResponse;
    error?: { message?: string; data?: Record<string, unknown> };
  };
  if (body.result) return body.result;
  // A JSON-RPC error carries the daemon failure in `data`, as the daemon client reads it.
  const data = body.error?.data ?? {};
  return {
    ok: false,
    error: {
      code: String(data.code ?? 'COMMAND_FAILED'),
      message: String(data.message ?? body.error?.message ?? 'Daemon RPC request failed'),
      ...(data.details && typeof data.details === 'object'
        ? { details: data.details as Record<string, unknown> }
        : {}),
      ...(typeof data.hint === 'string' ? { hint: data.hint } : {}),
    },
  } as DaemonResponse;
}
