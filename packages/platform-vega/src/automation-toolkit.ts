import { requireExecSuccess } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveVegaToolProvider } from './tool-provider.ts';

export type VegaDevice = Pick<DeviceInfo, 'id'>;

export const VEGA_DEVICE_COMMAND_TIMEOUT_MS = 30_000;

type ToolkitReply = { result?: unknown; error?: { message?: unknown } };

export async function callVegaToolkit(
  device: VegaDevice,
  method: 'getPageSource' | 'click' | 'setFocus' | 'getAttributes' | 'findObject',
  params: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<unknown> {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const result = await resolveVegaToolProvider().callToolkit(device.id, request, {
    allowFailure: true,
    timeoutMs: VEGA_DEVICE_COMMAND_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  requireExecSuccess(result, `The Vega Automation Toolkit failed to ${method}`, {
    deviceId: device.id,
  });
  const reply = parseToolkitReply(result.stdout, method, device.id);
  if (reply.error !== undefined) {
    throw new AppError('COMMAND_FAILED', `The Vega Automation Toolkit refused ${method}`, {
      deviceId: device.id,
      reason: typeof reply.error.message === 'string' ? reply.error.message : undefined,
    });
  }
  return reply.result;
}

function parseToolkitReply(stdout: string, method: string, deviceId: string): ToolkitReply {
  // why: a shell banner or curl noise can precede the JSON body
  const start = stdout.indexOf('{');
  if (start < 0) {
    throw new AppError(
      'COMMAND_FAILED',
      `The Vega Automation Toolkit answered nothing to ${method}; is an app in the foreground?`,
      { deviceId },
    );
  }
  try {
    return JSON.parse(stdout.slice(start)) as ToolkitReply;
  } catch (error) {
    throw new AppError('COMMAND_FAILED', 'The Vega Automation Toolkit answered invalid JSON', {
      deviceId,
      method,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}
