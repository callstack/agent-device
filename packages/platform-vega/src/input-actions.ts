import { type TvRemoteButton, toVegaTvRemoteKey } from '@agent-device/contracts/tv-remote';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { resolveVegaToolProvider } from './tool-provider.ts';

const VEGA_INPUT_TRANSPORT_OVERHEAD_MS = 10_000;

export async function pressVegaTvRemote(
  device: Pick<DeviceInfo, 'id'>,
  button: TvRemoteButton,
  durationMs?: number,
  signal?: AbortSignal,
): Promise<void> {
  const key = toVegaTvRemoteKey(button);
  requireExecSuccess(
    await resolveVegaToolProvider().pressRemote(device.id, key, durationMs, {
      allowFailure: true,
      timeoutMs: VEGA_INPUT_TRANSPORT_OVERHEAD_MS + (durationMs ?? 0),
      ...(signal ? { signal } : {}),
    }),
    `Failed to press Vega TV remote ${button}`,
    {
      button,
      deviceId: device.id,
    },
  );
}
