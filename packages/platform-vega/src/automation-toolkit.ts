import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { resolveVegaToolProvider } from './tool-provider.ts';

export type VegaDevice = Pick<DeviceInfo, 'id'>;

export const VEGA_DEVICE_COMMAND_TIMEOUT_MS = 30_000;

// A refusal sends `error` and no `result` key, and a stale element id answers `"result": null`, so a missing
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
  let body: string;
  try {
    body = await resolveVegaToolProvider().callToolkit(device.id, request, {
      timeoutMs: VEGA_DEVICE_COMMAND_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw createRequestCanceledError();
    if (error instanceof AppError) throw error;
    throw new AppError(
      'COMMAND_FAILED',
      `The Vega Automation Toolkit failed to ${method}`,
      { deviceId: device.id },
      error,
    );
  }
  const reply = parseToolkitReply(body, method, device.id);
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

function parseToolkitReply(body: string, method: string, deviceId: string): ToolkitReply {
  if (body.trim().length === 0) {
    throw new AppError(
      'COMMAND_FAILED',
      `The Vega Automation Toolkit answered nothing to ${method}; is an app in the foreground?`,
      { deviceId },
    );
  }
  try {
    return JSON.parse(body) as ToolkitReply;
  } catch {
    // `JSON.parse` quotes the text it choked on, and that slice is page-source or typed text from the
    // device; the caller needs to know the reply was unreadable, not what was in it
    throw new AppError('COMMAND_FAILED', 'The Vega Automation Toolkit answered invalid JSON', {
      deviceId,
      method,
    });
  }
}
