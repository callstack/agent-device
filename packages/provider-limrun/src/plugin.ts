import path from 'node:path';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import type {
  AttachmentInput,
  PluginConnection,
  ProviderAgentDevicePlugin,
} from 'agent-device/plugins';
import type { DeviceProviderPluginHost } from 'agent-device/plugins/device-host';
import {
  LIMRUN_CREDENTIAL_DORMANCY,
  limrunCredentialDeclaration,
  readLimrunCredentials,
  type LimrunCredentials,
} from './credentials.ts';
import { hostedLimrunCredentials } from './hosted-attachment.ts';
import { LIMRUN_CONNECTION_CAPABILITIES, LIMRUN_PROVIDER } from './device.ts';
import type { LimrunRuntimeDependencies } from './runtime-dependencies.ts';

export type LimrunPluginOptions = Readonly<{
  /**
   * Builds the runtime's host and platform adapters for one setup host. Defaults to the adapters
   * the host's own capabilities answer.
   */
  createDependencies?(
    host: DeviceProviderPluginHost,
  ): LimrunRuntimeDependencies | Promise<LimrunRuntimeDependencies>;
}>;

const LIMRUN_CONNECTION: PluginConnection = {
  capabilities: LIMRUN_CONNECTION_CAPABILITIES,
  // The connect callbacks load when the first `connect` runs them, so a process that only lists or
  // fingerprints this provider evaluates none of them.
  resolve: async (context) =>
    await (await import('./connection.ts')).createLimrunConnection().resolve(context),
  verify: async (context) =>
    await (await import('./connection.ts')).createLimrunConnection().verify(context),
};

/**
 * Limrun as a version 3 plugin: instances are rented from the Limrun API and driven through their
 * own ADB tunnel or Simulator bridge.
 *
 * The credentials are read from the setup host's environment, so the plugin declares exactly the
 * variables it reads there, narrowed per lease backend. Only this module's declaration is needed to
 * list, fingerprint, or route a `connect` to the provider: the connection's flags and credential
 * reading, the runtime, and its host adapters all load in the path that asks for them.
 */
export function limrunPlugin(options: LimrunPluginOptions = {}): ProviderAgentDevicePlugin {
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'provider',
        provider: LIMRUN_PROVIDER,
        credentials: limrunCredentialDeclaration(),
        connection: LIMRUN_CONNECTION,
        build: {
          variables: true,
          xcode: true,
          run: async (request, context) =>
            (await import('./build.ts')).runLimrunBuild(request, context),
          prepareOnMachine: async (request) =>
            (await import('./build-on-machine.ts')).prepareLimrunBuild(request),
        },
        hostedAttachment: {
          inspect: (input) => {
            const { ios, android } = hostedLimrunCredentials(input).instances ?? {};
            // The instance's own API URL names the assigned instance across renewals.
            return { target: 'mobile', assignment: (ios ?? android)?.apiUrl ?? '' };
          },
          bind: async (host: DeviceProviderPluginHost, input) =>
            await bindHostedRuntime(host, input, options),
        },
        setup: async (host: DeviceProviderPluginHost) => {
          const credentials = readLimrunCredentials(host.env);
          if (!credentials) return { dormant: LIMRUN_CREDENTIAL_DORMANCY };
          const registration = await createRegistration(host, credentials, options);
          await registration.runtime.prepareRentalRecovery();
          return registration;
        },
      },
    ],
  };
}

async function createRegistration(
  host: DeviceProviderPluginHost,
  credentials: LimrunCredentials,
  options: LimrunPluginOptions,
) {
  const [register, dependencies] = await Promise.all([
    import('./runtime.ts'),
    options.createDependencies
      ? options.createDependencies(host)
      : import('./host-dependencies.ts').then((module) =>
          module.createLimrunRuntimeDependencies(host),
        ),
  ]);
  return register.createLimrunRuntime(
    {
      ...credentials,
      ...(host.stateDir === undefined
        ? {}
        : {
            // HAR captures land beside the session files, under the daemon's state dir.
            networkHarDir: path.join(host.stateDir, 'network-har'),
          }),
    },
    dependencies,
    { includePlatformModule: true },
  );
}

/**
 * The runtime of a cloud-booked instance. It drives only the instance in the attachment, refuses
 * redirects that would carry the scoped token, and shuts down when the token expires.
 */
async function bindHostedRuntime(
  host: DeviceProviderPluginHost,
  input: AttachmentInput,
  options: LimrunPluginOptions,
) {
  const credentials = hostedLimrunCredentials(input);
  const expiresAt = Date.parse(input.expiresAt);
  if (!(expiresAt > Date.now())) {
    throw new AppError('COMMAND_FAILED', 'The Limrun attachment credential expired.', {
      reason: CLOUD_ATTACHMENT_REASONS.tokenRejected.reason,
    });
  }
  const registration = await createRegistration(host, credentials, options);
  const { refuseHostedInstanceRedirects } = await import('./hosted-instance-http.ts');
  const restoreFetch = refuseHostedInstanceRedirects([input.token]);
  try {
    await registration.runtime.prepareRentalRecovery();
  } catch (error) {
    restoreFetch();
    throw error;
  }
  const cancelShutdown = shutdownHostedRuntimeAt(expiresAt, () => registration.runtime.shutdown());
  return {
    ...registration,
    dispose: () => {
      cancelShutdown();
      restoreFetch();
    },
  };
}

const HOSTED_SHUTDOWN_RETRY_MS = 5_000;

function shutdownHostedRuntimeAt(deadline: number, close: () => Promise<void>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const schedule = (delay: number) => {
    if (cancelled) return;
    timer = setTimeout(arm, delay);
    timer.unref();
  };
  const arm = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      void close().catch(() => schedule(HOSTED_SHUTDOWN_RETRY_MS));
      return;
    }
    schedule(Math.min(remaining, 2_147_483_647));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}
