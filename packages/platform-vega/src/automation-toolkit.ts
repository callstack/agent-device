import { requireExecSuccess } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveVegaToolProvider } from './tool-provider.ts';

export type VegaDevice = Pick<DeviceInfo, 'id'>;

export const VEGA_DEVICE_COMMAND_TIMEOUT_MS = 30_000;

// why: a refusal sends `error` and no `result` key, and a stale element id answers `"result": null`, so a missing
// reply is told from an answered one by whether the `result` key was sent
type ToolkitReply = Readonly<{
  result?: unknown;
  error?: { message?: unknown } | null;
}>;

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
  if (reply.error !== undefined && reply.error !== null) {
    throw new AppError('COMMAND_FAILED', `The Vega Automation Toolkit refused ${method}`, {
      deviceId: device.id,
      reason:
        typeof reply.error === 'object' &&
        typeof (reply.error as { message?: unknown }).message === 'string'
          ? (reply.error as { message: string }).message
          : undefined,
    });
  }
  if (!Object.hasOwn(reply, 'result')) {
    throw new AppError(
      'COMMAND_FAILED',
      `The Vega Automation Toolkit answered ${method} with neither a result nor an error`,
      { deviceId: device.id, method },
    );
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
  } catch {
    // why: JSON.parse quotes the slice it choked on, and that slice is page-source or typed text from the
    // device; the caller needs to know the reply was unreadable, not what was in it
    throw new AppError('COMMAND_FAILED', 'The Vega Automation Toolkit answered invalid JSON', {
      deviceId,
      method,
    });
  }
}
