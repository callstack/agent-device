import type { AgentDevicePlugin, ProviderPluginHost } from 'agent-device/plugins';
import { REVYL_PROVIDER } from './device.ts';
import {
  REVYL_API_KEY_VARIABLE,
  REVYL_API_URL_VARIABLE,
  REVYL_ARTIFACT_ORIGINS_VARIABLE,
} from './credentials.ts';
import { setupRevylPlugin } from './plugin-setup.ts';

export type RevylPluginOptions = {
  /** Used instead of `REVYL_API_KEY` when set. */
  apiKey?: string;
  /** Used instead of `REVYL_API_URL` when set; the public backend is used when neither is set. */
  apiUrl?: string;
  /** Exact HTTPS origins that may receive session build uploads. */
  artifactOrigins?: readonly string[];
};

/**
 * Revyl cloud devices as a plugin: a device is rented from the Revyl backend and driven through its
 * device-proxy actions, with no WebDriver or Appium session in between.
 *
 * The configuration comes from `options`, with `REVYL_API_KEY`, optional `REVYL_API_URL`, and
 * `REVYL_ARTIFACT_ORIGINS` environment variables as the fallback. The plugin declares only the
 * variables it reads from the environment: a value passed as an option is not part of the
 * environment the daemon fingerprints.
 */
function revyl(options: RevylPluginOptions = {}): AgentDevicePlugin {
  // Each option replaces its own variable and nothing else: an `apiUrl` with no `apiKey` still has
  // the key read from the environment, and a `apiKey` with no `apiUrl` still reads the URL there.
  const overridden: Record<string, string> = {};
  if (options.apiKey !== undefined) overridden[REVYL_API_KEY_VARIABLE] = options.apiKey;
  if (options.apiUrl !== undefined) overridden[REVYL_API_URL_VARIABLE] = options.apiUrl;
  if (options.artifactOrigins !== undefined) {
    overridden[REVYL_ARTIFACT_ORIGINS_VARIABLE] = options.artifactOrigins.join(',');
  }
  const withCredentials = (host: ProviderPluginHost): ProviderPluginHost =>
    Object.keys(overridden).length === 0 ? host : { ...host, env: { ...host.env, ...overridden } };
  // Only a variable this plugin still reads from the environment is declared: one the options carry
  // is not part of what the daemon fingerprints.
  const environmentVariables = [
    ...(options.apiKey === undefined ? [REVYL_API_KEY_VARIABLE] : []),
    ...(options.apiUrl === undefined ? [REVYL_API_URL_VARIABLE] : []),
    ...(options.artifactOrigins === undefined ? [REVYL_ARTIFACT_ORIGINS_VARIABLE] : []),
  ];
  return {
    apiVersion: 2,
    provider: REVYL_PROVIDER,
    credentials: { variables: environmentVariables },
    connection: {
      capabilities: {
        leaseKind: 'direct-device-provider',
        requiresAppAttachment: false,
        requiresRemoteDaemon: false,
        supportsArtifacts: false,
        // Deferred app selection means `open <uploaded-asset-name>` creates the device from an asset
        // already uploaded to the provider. Revyl starts a device with or without an app and puts a
        // build on a running one with `install`, so the first device command allocates as usual.
        supportsDeferredAppSelection: false,
        supportsDirectPortReverse: false,
        usesCloudWebDriverLease: false,
        holdsCloudDevice: true,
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
    setup: async (host) => await setupRevylPlugin(withCredentials(host)),
  };
}

export { revyl as default };
export { revylSessionIdForLease } from './device.ts';
