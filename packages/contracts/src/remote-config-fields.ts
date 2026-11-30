import type { DeviceTarget, PlatformSelector } from '@agent-device/kernel/device';
import type { ReasonTable } from '@agent-device/kernel/errors';
import type {
  DaemonServerMode,
  DaemonTransportPreference,
  LeaseBackend,
  SessionIsolationMode,
} from '@agent-device/kernel/contracts';

// The remote-config profile field groups that `CliFlags` is composed from.
//
// `remote/` owns reading and validating a profile; the flag vocabulary those fields become
// is a contract, and contracts/cli-flags.ts spreads both groups into `CliFlags` directly.

import type { MetroPrepareKind } from './metro.ts';

/**
 * Screen orientation a hosted provider session starts in. Distinct from `DeviceRotation`
 * (`contracts/device-rotation.ts`): that is a four-way runtime rotation command, this is the
 * two-way session-creation capability hosted providers accept.
 */
export const PROVIDER_DEVICE_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type ProviderDeviceOrientation = (typeof PROVIDER_DEVICE_ORIENTATIONS)[number];

/** Device pool a hosted provider session is created in: physical devices or emulators/simulators. */
export const PROVIDER_DEVICE_TYPES = ['real', 'virtual'] as const;
export type ProviderDeviceType = (typeof PROVIDER_DEVICE_TYPES)[number];

/** Why a provider response was rejected before its body was accepted. */
export const PROVIDER_RESPONSE_REASONS = {
  // A provider answered with more bytes than the response budget allows.
  tooLarge: { reason: 'provider_response_too_large' },
} as const satisfies ReasonTable<'provider response'>;

/**
 * How a client sends a remote command. `health` reads `/health` before each command RPC. `checked`
 * sends a standalone command on the checked RPC route, where the server refuses protocol skew
 * itself, so the command takes one round trip. Only the remote-config profile sets it, and
 * `connect` records it only when every link of the remote advertises `checked-rpc`.
 */
export const DAEMON_RPC_MODES = ['health', 'checked'] as const;
export type DaemonRpcMode = (typeof DAEMON_RPC_MODES)[number];

export type CloudProviderProfileFields = {
  providerApp?: string;
  providerOsVersion?: string;
  providerDeviceType?: ProviderDeviceType;
  providerProject?: string;
  providerBuild?: string;
  providerSessionName?: string;
  providerDeviceOrientation?: ProviderDeviceOrientation;
  providerGeoLocation?: string;
  providerTimezone?: string;
  providerAppiumVersion?: string;
  providerLanguage?: string;
  providerLocale?: string;
  providerNetworkProfile?: string;
  providerCustomNetwork?: string;
  providerNoResignApp?: boolean;
  /**
   * Asks a provider that supports it to capture session network traffic and deliver it as a HAR
   * artifact.
   */
  providerNetworkLogs?: boolean;
  /** With `providerNetworkLogs`: comma-separated tunnel selectors replacing the default capture list. */
  providerNetworkHosts?: string;
  awsProjectArn?: string;
  awsDeviceArn?: string;
  awsAppArn?: string;
  awsRegion?: string;
  awsInteractionMode?: 'INTERACTIVE' | 'NO_VIDEO' | 'VIDEO_ONLY';
};

/** Canonical CLI flag for each profile field, so an error can name a recovery action. */
export const PROVIDER_PROFILE_FIELD_FLAGS: Readonly<
  Record<keyof CloudProviderProfileFields, string>
> = {
  providerApp: '--provider-app',
  providerOsVersion: '--provider-os-version',
  providerDeviceType: '--provider-device-type',
  providerProject: '--provider-project',
  providerBuild: '--provider-build',
  providerSessionName: '--provider-session-name',
  providerDeviceOrientation: '--provider-device-orientation',
  providerGeoLocation: '--provider-geo-location',
  providerTimezone: '--provider-timezone',
  providerAppiumVersion: '--provider-appium-version',
  providerLanguage: '--provider-language',
  providerLocale: '--provider-locale',
  providerNetworkProfile: '--provider-network-profile',
  providerCustomNetwork: '--provider-custom-network',
  providerNoResignApp: '--provider-no-resign-app',
  providerNetworkLogs: '--provider-network-logs',
  providerNetworkHosts: '--provider-network-hosts',
  awsProjectArn: '--aws-project-arn',
  awsDeviceArn: '--aws-device-arn',
  awsAppArn: '--aws-app-arn',
  awsRegion: '--aws-region',
  awsInteractionMode: '--aws-interaction-mode',
};

/** Other spellings the CLI accepts for a profile field, so an error also names the one typed. */
export const PROVIDER_PROFILE_FIELD_FLAG_ALIASES: Readonly<
  Partial<Record<keyof CloudProviderProfileFields, readonly string[]>>
> = {
  providerOsVersion: ['--os-version'],
  providerDeviceOrientation: ['--device-orientation'],
  providerGeoLocation: ['--geo-location'],
  providerTimezone: ['--timezone'],
  providerAppiumVersion: ['--appium-version'],
  providerLanguage: ['--language'],
  providerLocale: ['--locale'],
  providerNetworkProfile: ['--network-profile'],
  providerCustomNetwork: ['--custom-network'],
};

export type RemoteConfigMetroOptions = {
  metroProjectRoot?: string;
  metroKind?: MetroPrepareKind;
  metroPublicBaseUrl?: string;
  metroProxyBaseUrl?: string;
  metroBearerToken?: string;
  metroPreparePort?: number;
  metroListenHost?: string;
  metroStatusHost?: string;
  metroStartupTimeoutMs?: number;
  metroProbeTimeoutMs?: number;
  metroRuntimeFile?: string;
  metroNoReuseExisting?: boolean;
  metroNoInstallDeps?: boolean;
  launchUrl?: string;
};

/**
 * How to reach a daemon and which lease/tenant the request belongs to.
 *
 * Sibling of `CloudProviderProfileFields` above, and here for the same reason: `remote/` owns
 * reading and validating a profile, but the field vocabulary is a contract that zones below
 * `remote/` are stated in terms of — the public API config is composed from both groups. Leaving
 * this one in `remote/` made every consumer of that composition declare itself in terms of a
 * rank-4 zone.
 */
export type RemoteConnectionProfileFields = {
  stateDir?: string;
  daemonBaseUrl?: string;
  daemonAuthToken?: string;
  daemonTransport?: DaemonTransportPreference;
  daemonServerMode?: DaemonServerMode;
  /**
   * How a remote command is sent; see `DaemonRpcMode`. The CLI sets it only from the connection
   * `connect` recorded. An SDK caller that sets `checked` opts in explicitly: its standalone
   * commands are not fenced to one daemon instance, and a remote that does not serve the checked
   * route answers 404, which fails typed (`remote_checked_rpc_unsupported`) and is never resent.
   */
  daemonRpc?: DaemonRpcMode;
  tenant?: string;
  sessionIsolation?: SessionIsolationMode;
  runId?: string;
  leaseId?: string;
  leaseBackend?: LeaseBackend;
  leaseProvider?: string;
  deviceKey?: string;
  clientId?: string;
};

/** A resolved remote-config profile: the field groups above plus the device-selection fields. */
export type RemoteConfigProfile = RemoteConfigMetroOptions &
  CloudProviderProfileFields &
  RemoteConnectionProfileFields & {
    platform?: PlatformSelector;
    target?: DeviceTarget;
    device?: string;
    udid?: string;
    serial?: string;
    osVersion?: string;
    imageTag?: string;
    deviceMode?: string;
    deviceBaseline?: string;
    physical?: boolean;
    iosSimulatorDeviceSet?: string;
    androidDeviceAllowlist?: string;
    session?: string;
  };
