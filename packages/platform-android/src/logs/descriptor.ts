import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  DurableDescriptorCodec,
  DurableResourceEnvelope,
} from '@agent-device/contracts/durable-resource-envelope';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import { APP_LOG_RESOURCE_KIND } from '@agent-device/contracts/app-log-runtime';
import { createDurableResourceEnvelope, encodeDurableDescriptor } from '@agent-device/capture-kit';
import { decodeAppLogLifetimeId } from '@agent-device/capture-kit/app-log-lifetime-id';

const TRANSPORTS = [
  'android-logcat-local',
  'android-logcat-transport-composed',
  'android-apksim-control',
] as const;

export type AndroidAppLogDescriptor = Readonly<{
  transport: (typeof TRANSPORTS)[number];
  outputPath: string;
  pidPath: string;
  /** Absent on a descriptor written before app logs were scoped to a session lifetime. */
  lifetimeId?: string;
}>;

export const androidAppLogDescriptorCodec: DurableDescriptorCodec<
  AndroidAppLogDescriptor,
  typeof APP_LOG_RESOURCE_KIND
> = Object.freeze({
  resourceKind: APP_LOG_RESOURCE_KIND,
  version: 1,
  encode: (descriptor: AndroidAppLogDescriptor) => ({ ...descriptor }),
  decode: (body) => {
    const lifetime = decodeAppLogLifetimeId(body.lifetimeId);
    const transport = TRANSPORTS.find((name) => name === body.transport);
    if (
      !transport ||
      !isNonEmptyString(body.outputPath) ||
      !isNonEmptyString(body.pidPath) ||
      !lifetime
    ) {
      return { status: 'invalid', message: 'Invalid Android app-log descriptor' } as const;
    }
    return {
      status: 'decoded',
      descriptor: Object.freeze({
        transport,
        outputPath: body.outputPath,
        pidPath: body.pidPath,
        ...lifetime,
      }),
    } as const;
  },
});

export function createAndroidAppLogEnvelope(input: {
  sessionId: string;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  fence: { token: string; generation: number };
  descriptor: AndroidAppLogDescriptor;
}): DurableResourceEnvelope<'app-log'> {
  const decoded = androidAppLogDescriptorCodec.decode(input.descriptor);
  if (decoded.status !== 'decoded') throw new TypeError(decoded.message);
  return createDurableResourceEnvelope({
    resourceKind: APP_LOG_RESOURCE_KIND,
    sessionId: input.sessionId,
    device: {
      id: input.device.id,
      family: 'android',
      kind: input.device.kind,
      ...(input.device.target === undefined ? {} : { target: input.device.target }),
    },
    owner: input.owner,
    fence: input.fence,
    lifecycle: 'open',
    descriptor: encodeDurableDescriptor(androidAppLogDescriptorCodec, decoded.descriptor),
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
