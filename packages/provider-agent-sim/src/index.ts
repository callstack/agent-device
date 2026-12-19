import type { ProviderAgentDevicePlugin } from 'agent-device/plugins';

import { agentSimCommand, PROVIDER, selectedPhone } from './phone.ts';
import { createRuntime } from './runtime.ts';

export default function agentSim() {
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'provider',
        provider: PROVIDER,
        credentials: { variables: [] },
        connection: {
          capabilities: {
            leaseKind: 'direct-device-provider',
            requiresAppAttachment: false,
            requiresRemoteDaemon: false,
            supportsArtifacts: false,
            supportsDeferredAppSelection: true,
            supportsDirectPortReverse: false,
            usesCloudWebDriverLease: false,
          },
          async resolve({ flags, host }) {
            const device =
              flags.device ??
              selectedPhone((await host.runHostCommand(PROVIDER, ['status'])).stdout).name;
            return {
              profile: { leaseProvider: PROVIDER, platform: 'ios', target: 'mobile', device },
            };
          },
          async verify({ flags, host }) {
            const { stdout } = await host.runHostCommand(PROVIDER, ['status']);
            const { name } = selectedPhone(stdout, flags.device);
            return {
              provider: PROVIDER,
              service: PROVIDER,
              verificationMessage: 'Found a running agent-sim phone.',
              device: { status: 'verified', platform: 'ios', name },
              app: { status: 'deferred' },
            };
          },
        },
        setup: (host) => createRuntime(agentSimCommand(host.env)),
      },
    ],
  } satisfies ProviderAgentDevicePlugin;
}
