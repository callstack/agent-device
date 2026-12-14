import type { PlatformHost } from 'agent-device/plugins';
import { AppError } from '@agent-device/kernel/errors';
import type { VegaCommandOptions } from './command-host.ts';
import type { VegaDeviceShell } from './device-shell.ts';

/** Posts a JSON-RPC request to a device's Automation Toolkit over the port `vda forward` maps to it. */
export type VegaToolkitClient = Readonly<{
  call(deviceId: string, request: string, options?: VegaCommandOptions): Promise<string>;
}>;

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * One loopback HTTP request per call, through the host, instead of a `vda shell` running `curl`: the shell
 * costs a process start and a device login per call. A refused connection sent nothing, and means the forward
 * went away, as when `vda` restarted, so the device is forwarded again once. Any other failure may have reached
 * the toolkit, which clicks and focuses, so it is reported rather than repeated.
 */
export function createVegaToolkitClient(
  deviceShell: Pick<VegaDeviceShell, 'toolkitPort' | 'forgetToolkitPort'>,
  requestLoopbackHttp: PlatformHost['requestLoopbackHttp'],
): VegaToolkitClient {
  // One budget covers the forward, the request and its one retry, so a call never outlives its `timeoutMs`.
  const post = async (
    deviceId: string,
    request: string,
    options: VegaCommandOptions,
    deadline: number,
  ): Promise<string> => {
    const port = await deviceShell.toolkitPort(deviceId, options.signal);
    const response = await requestLoopbackHttp({
      port,
      body: request,
      timeoutMs: Math.max(1, deadline - Date.now()),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new AppError('COMMAND_FAILED', 'The Vega Automation Toolkit answered an HTTP error', {
        deviceId,
        status: response.status,
      });
    }
    return response.body;
  };

  return Object.freeze({
    call: async (deviceId, request, options = {}) => {
      const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      try {
        return await post(deviceId, request, options, deadline);
      } catch (error) {
        if (!isConnectionRefused(error)) throw error;
        deviceShell.forgetToolkitPort(deviceId);
        return await post(deviceId, request, options, deadline);
      }
    },
  });
}

function isConnectionRefused(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'ECONNREFUSED'
  );
}
