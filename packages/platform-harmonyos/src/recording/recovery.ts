import { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { CleanupOutcome } from '@agent-device/contracts/durable-resource';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import {
  type ScreenRecordingStartInput,
  SCREEN_RECORDING_RESOURCE_KIND,
} from '@agent-device/contracts/screen-recording-runtime';
import { createOpenResourceEnvelope, encodeDurableDescriptor } from '@agent-device/capture-kit';

export type HarmonyRecordingDescriptor = Readonly<{
  backend: 'harmony-screen-recorder';
  fileName: string;
  remotePath: string;
}>;

type HarmonyDescriptorCodec = DurableDescriptorCodec<
  HarmonyRecordingDescriptor,
  typeof SCREEN_RECORDING_RESOURCE_KIND
>;

export const harmonyRecordingDescriptorCodec: HarmonyDescriptorCodec = Object.freeze({
  resourceKind: SCREEN_RECORDING_RESOURCE_KIND,
  version: 1,
  encode: (descriptor) => ({ ...descriptor }),
  decode: (body) =>
    body.backend === 'harmony-screen-recorder' &&
    typeof body.fileName === 'string' &&
    isCanonicalHarmonyRecordingFileName(body.fileName) &&
    body.remotePath === `/data/local/tmp/${body.fileName}`
      ? ({
          status: 'decoded',
          descriptor: Object.freeze({
            backend: 'harmony-screen-recorder',
            fileName: body.fileName,
            remotePath: body.remotePath,
          }),
        } as const)
      : ({ status: 'invalid', message: 'Invalid HarmonyOS screen-recording descriptor' } as const),
});

export function createHarmonyRecordingEnvelope(params: {
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  input: ScreenRecordingStartInput;
  descriptor: HarmonyRecordingDescriptor;
}) {
  return createOpenResourceEnvelope(SCREEN_RECORDING_RESOURCE_KIND, {
    ...params,
    descriptor: encodeDurableDescriptor(harmonyRecordingDescriptorCodec, params.descriptor),
  });
}

export function cleanupRecoveredHarmonyRecording(
  body: Parameters<HarmonyDescriptorCodec['decode']>[0],
): CleanupOutcome {
  const decoded = harmonyRecordingDescriptorCodec.decode(body);
  return decoded.status === 'decoded'
    ? {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
        message:
          'HarmonyOS recorder ownership cannot be proven after daemon restart; no recorder was stopped.',
      }
    : { status: 'cleanup-pending', reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason };
}

function isCanonicalHarmonyRecordingFileName(value: string): boolean {
  return /^agent-device-recording-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.mp4$/i.test(
    value,
  );
}
