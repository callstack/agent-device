import type { ReasonTable } from '@agent-device/kernel/errors';

export type { CompanionTunnelScope, MetroBridgeScope } from '../companion-tunnel-scope.ts';
export type {
  MetroBridgeResult,
  MetroPrepareKind,
  MetroPrepareOptions,
  MetroPrepareResult,
  MetroReloadOptions,
  MetroReloadResult,
  PrepareMetroRuntimeResult,
  ReloadMetroResult,
  ResolvedMetroKind,
} from '../metro.ts';
export type {
  ConnectionProviderCapabilities,
  ProviderConnectionResource,
  ProviderConnectionVerification,
} from '../provider-connection.ts';
export {
  DAEMON_RPC_MODES,
  PROVIDER_DEVICE_ORIENTATIONS,
  PROVIDER_DEVICE_TYPES,
  PROVIDER_PROFILE_FIELD_FLAG_ALIASES,
  PROVIDER_PROFILE_FIELD_FLAGS,
} from '../remote-config-fields.ts';

/** Why a provider response was rejected before its body was accepted. */
export const PROVIDER_RESPONSE_REASONS = {
  // A provider answered with more bytes than the response budget allows.
  tooLarge: { reason: 'provider_response_too_large' },
} as const satisfies ReasonTable<'provider response'>;

export type {
  CloudProviderProfileFields,
  DaemonRpcMode,
  ProviderDeviceOrientation,
  ProviderDeviceType,
  RemoteConfigMetroOptions,
  RemoteConfigProfile,
  RemoteConnectionProfileFields,
} from '../remote-config-fields.ts';
