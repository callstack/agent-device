import { APP_LOG_RESOURCE_KIND } from '@agent-device/contracts/app-log-runtime';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import { decodeAppLogLifetimeId } from '@agent-device/capture-kit/app-log-lifetime-id';

type TvAppLogDescriptor = Readonly<{
  transport: string;
  tv: string;
  appBundleId: string;
  outputPath: string;
  /** Absent on a descriptor written before app logs were scoped to a session lifetime. */
  lifetimeId?: string;
}>;

export function appLogDescriptorCodec(
  transport: string,
  label: string,
): DurableDescriptorCodec<TvAppLogDescriptor, typeof APP_LOG_RESOURCE_KIND> {
  return Object.freeze({
    resourceKind: APP_LOG_RESOURCE_KIND,
    version: 1,
    encode: (descriptor) => ({ ...descriptor }),
    decode: (body) => {
      const lifetime = decodeAppLogLifetimeId(body.lifetimeId);
      return body.transport === transport &&
        typeof body.tv === 'string' &&
        typeof body.appBundleId === 'string' &&
        typeof body.outputPath === 'string' &&
        lifetime
        ? {
            status: 'decoded',
            descriptor: {
              transport,
              tv: body.tv,
              appBundleId: body.appBundleId,
              outputPath: body.outputPath,
              ...lifetime,
            },
          }
        : { status: 'invalid', message: `Invalid ${label} app-log descriptor` };
    },
  });
}
