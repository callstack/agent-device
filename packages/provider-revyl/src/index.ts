import type { ProviderAgentDevicePlugin, ProviderPluginHost } from 'agent-device/plugins';
import { REVYL_PROVIDER } from './device.ts';
import {
  inspectRevylAttachment,
  REVYL_API_KEY_VARIABLE,
  REVYL_API_URL_VARIABLE,
} from './credentials.ts';
import { setupRevylPlugin } from './plugin-setup.ts';

export type RevylPluginOptions = {
  /** Used instead of `REVYL_API_KEY` when set. */
  apiKey?: string;
  /** Used instead of `REVYL_API_URL` when set; the public backend is used when neither is set. */
  apiUrl?: string;
};

/**
 * Revyl cloud devices as a plugin: a device is rented from the Revyl backend and driven through its
 * device-proxy actions, with no WebDriver or Appium session in between.
 *
 * The credentials come from `options`, with `REVYL_API_KEY` and the optional `REVYL_API_URL`
 * environment variables as the fallback. The plugin declares only the variables it reads from the
 * environment: a credential passed as an option is not part of the environment the daemon
 * fingerprints.
 */
function revyl(options: RevylPluginOptions = {}): ProviderAgentDevicePlugin {
  // Each option replaces its own variable and nothing else: an `apiUrl` with no `apiKey` still has
  // the key read from the environment, and a `apiKey` with no `apiUrl` still reads the URL there.
  const overridden: Record<string, string> = {};
  if (options.apiKey !== undefined) overridden[REVYL_API_KEY_VARIABLE] = options.apiKey;
  if (options.apiUrl !== undefined) overridden[REVYL_API_URL_VARIABLE] = options.apiUrl;
  const withCredentials = (host: ProviderPluginHost): ProviderPluginHost =>
    Object.keys(overridden).length === 0 ? host : { ...host, env: { ...host.env, ...overridden } };
  // Only a variable this plugin still reads from the environment is declared: one the options carry
  // is not part of what the daemon fingerprints.
  const environmentVariables = [
    ...(options.apiKey === undefined ? [REVYL_API_KEY_VARIABLE] : []),
    ...(options.apiUrl === undefined ? [REVYL_API_URL_VARIABLE] : []),
  ];
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'provider',
        provider: REVYL_PROVIDER,
        credentials: { variables: environmentVariables },
        connection: {
          capabilities: {
            leaseKind: 'direct-device-provider',
            requiresAppAttachment: false,
            requiresRemoteDaemon: false,
            // `artifacts` links the session's Revyl page: live while it runs, its recording after.
            supportsArtifacts: true,
            // Deferred app selection means `open <uploaded-asset-name>` creates the device from an asset
            // already uploaded to the provider. Revyl starts a device with or without an app and puts a
            // build on a running one with `install`, so the first device command allocates as usual.
            supportsDeferredAppSelection: false,
            supportsDirectPortReverse: false,
            usesCloudWebDriverLease: false,
            holdsCloudDevice: true,
          },
          profileFacts: async (platform, input) => {
            if (platform !== 'ios' && platform !== 'android') return {};
            if (input) {
              const { requireRevylInput } = await import('./interaction-support.ts');
              await requireRevylInput(platform, input);
            }
            return (await import('./facts-runtime.ts')).revylProfileFacts(platform);
          },
          resolve: (context) =>
            import('./connection.ts').then(({ createRevylConnection }) =>
              createRevylConnection(withCredentials(context.host)).resolve(context),
            ),
          verify: async (context) =>
            await (
              await import('./connection.ts')
            )
              .createRevylConnection(withCredentials(context.host))
              .verify(context),
        },
        hostedAttachment: {
          // Device actions go straight to Revyl with a per-session token; the route form stays readable.
          attachMode: 'direct',
          inspect: (input) => inspectRevylAttachment(input),
          bind: async (host, input) =>
            await (await import('./hosted-attachment.ts')).bindRevylAttachment(host, input),
        },
        setup: async (host) => await setupRevylPlugin(withCredentials(host)),
      },
    ],
  };
}

export { revyl as default };
export { revylSessionIdForLease } from './device.ts';
