import {
  DAEMON_RPC_MODES,
  PROVIDER_DEVICE_ORIENTATIONS,
  PROVIDER_DEVICE_TYPES,
  type RemoteConfigProfile,
} from '@agent-device/contracts/remote';
// Declared in contracts/ so zones below remote/ can be stated in terms of the profile vocabulary;
// re-exported here because this module is where consumers already import it from.
export type { RemoteConfigProfile } from '@agent-device/contracts/remote';
import { LEASE_BACKENDS } from '@agent-device/kernel/contracts';
import { buildPrimaryEnvVarName } from '@agent-device/kernel/source-value';
import { PLATFORM_SELECTORS } from '@agent-device/kernel/device';

export type RemoteConfigProfileOptions = {
  configPath: string;
  cwd: string;
  env: Record<string, string | undefined>;
};

export type ResolvedRemoteConfigProfile = {
  resolvedPath: string;
  profile: RemoteConfigProfile;
};

export type RemoteConfigFieldSpec = {
  key: keyof RemoteConfigProfile;
  type: 'string' | 'stringList' | 'int' | 'boolean' | 'enum';
  enumValues?: readonly string[];
  min?: number;
  max?: number;
  path?: boolean;
  env?: false;
};

export const REMOTE_CONFIG_FIELD_SPECS = [
  { key: 'stateDir', type: 'string', path: true },
  { key: 'daemonBaseUrl', type: 'string' },
  { key: 'daemonAuthToken', type: 'string' },
  { key: 'daemonTransport', type: 'enum', enumValues: ['auto', 'socket', 'http'] },
  { key: 'daemonServerMode', type: 'enum', enumValues: ['socket', 'http', 'dual'] },
  { key: 'tenant', type: 'string' },
  { key: 'sessionIsolation', type: 'enum', enumValues: ['none', 'tenant'] },
  { key: 'runId', type: 'string' },
  { key: 'leaseId', type: 'string' },
  { key: 'leaseBackend', type: 'enum', enumValues: LEASE_BACKENDS },
  { key: 'platform', type: 'enum', enumValues: PLATFORM_SELECTORS },
  { key: 'target', type: 'enum', enumValues: ['mobile', 'tv', 'desktop'] },
  { key: 'device', type: 'string' },
  { key: 'udid', type: 'string' },
  { key: 'serial', type: 'string' },
  // The device spec only a proxy backend honours; no environment variable sets it.
  { key: 'osVersion', type: 'string', env: false },
  { key: 'imageTag', type: 'string', env: false },
  { key: 'deviceMode', type: 'string', env: false },
  { key: 'deviceBaseline', type: 'string', env: false },
  { key: 'deviceNeeds', type: 'stringList', env: false },
  { key: 'physical', type: 'boolean', env: false },
  {
    key: 'iosSimulatorDeviceSet',
    type: 'string',
    path: true,
    env: false,
  },
  { key: 'androidDeviceAllowlist', type: 'string' },
  { key: 'session', type: 'string' },
  { key: 'providerApp', type: 'string' },
  { key: 'providerOsVersion', type: 'string' },
  { key: 'providerDeviceType', type: 'enum', enumValues: PROVIDER_DEVICE_TYPES },
  { key: 'providerProject', type: 'string' },
  { key: 'providerBuild', type: 'string' },
  { key: 'providerSessionName', type: 'string' },
  {
    key: 'providerDeviceOrientation',
    type: 'enum',
    enumValues: PROVIDER_DEVICE_ORIENTATIONS,
  },
  { key: 'providerGeoLocation', type: 'string' },
  { key: 'providerTimezone', type: 'string' },
  { key: 'providerAppiumVersion', type: 'string' },
  { key: 'providerLanguage', type: 'string' },
  { key: 'providerLocale', type: 'string' },
  { key: 'providerNetworkProfile', type: 'string' },
  { key: 'providerCustomNetwork', type: 'string' },
  { key: 'providerNoResignApp', type: 'boolean' },
  { key: 'providerLocal', type: 'boolean' },
  { key: 'providerLocalIdentifier', type: 'string' },
  { key: 'providerNetworkLogs', type: 'boolean' },
  { key: 'providerNetworkHosts', type: 'string' },
  { key: 'awsProjectArn', type: 'string' },
  { key: 'awsDeviceArn', type: 'string' },
  { key: 'awsAppArn', type: 'string' },
  { key: 'awsRegion', type: 'string' },
  {
    key: 'awsInteractionMode',
    type: 'enum',
    enumValues: ['INTERACTIVE', 'NO_VIDEO', 'VIDEO_ONLY'],
  },
  { key: 'metroProjectRoot', type: 'string', path: true },
  { key: 'metroKind', type: 'enum', enumValues: ['auto', 'react-native', 'expo', 'repack'] },
  { key: 'metroPublicBaseUrl', type: 'string' },
  { key: 'metroProxyBaseUrl', type: 'string' },
  { key: 'metroBearerToken', type: 'string' },
  { key: 'metroPreparePort', type: 'int', min: 1, max: 65535 },
  { key: 'metroListenHost', type: 'string' },
  { key: 'metroStatusHost', type: 'string' },
  { key: 'metroStartupTimeoutMs', type: 'int', min: 1 },
  { key: 'metroProbeTimeoutMs', type: 'int', min: 1 },
  { key: 'metroRuntimeFile', type: 'string', path: true },
  { key: 'metroNoReuseExisting', type: 'boolean' },
  { key: 'metroNoInstallDeps', type: 'boolean' },
  { key: 'launchUrl', type: 'string' },
] as const satisfies readonly RemoteConfigFieldSpec[];

const REMOTE_CONFIG_LEASE_FIELD_SPECS = [
  { key: 'leaseProvider', type: 'string', env: false },
  { key: 'deviceKey', type: 'string', env: false },
  { key: 'clientId', type: 'string', env: false },
] as const satisfies readonly RemoteConfigFieldSpec[];

/**
 * Profile-only: no flag or environment variable sets it. `connect` checks the remote serves checked
 * RPC before it records the mode in the connection, and commands read it from there.
 */
const REMOTE_CONFIG_DAEMON_RPC_FIELD_SPEC = {
  key: 'daemonRpc',
  type: 'enum',
  enumValues: DAEMON_RPC_MODES,
  env: false,
} as const satisfies RemoteConfigFieldSpec;

export const REMOTE_CONFIG_PROFILE_FIELD_SPECS = [
  ...REMOTE_CONFIG_FIELD_SPECS,
  ...REMOTE_CONFIG_LEASE_FIELD_SPECS,
  REMOTE_CONFIG_DAEMON_RPC_FIELD_SPEC,
] as const satisfies readonly RemoteConfigFieldSpec[];

const remoteConfigFieldSpecByKey = new Map(
  REMOTE_CONFIG_PROFILE_FIELD_SPECS.map((spec) => [spec.key, spec]),
);

export function getRemoteConfigFieldSpec(
  key: keyof RemoteConfigProfile,
): RemoteConfigFieldSpec | undefined {
  return remoteConfigFieldSpecByKey.get(key);
}

export function getRemoteConfigEnvNames(key: keyof RemoteConfigProfile): string[] {
  const spec = getRemoteConfigFieldSpec(key);
  if (spec?.env === false) return [];
  return [buildPrimaryEnvVarName(key)];
}
