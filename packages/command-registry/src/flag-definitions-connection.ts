import { LEASE_BACKENDS } from '@agent-device/kernel/contracts';
import {
  PROVIDER_DEVICE_ORIENTATIONS,
  PROVIDER_DEVICE_TYPES,
  PROVIDER_PROFILE_FIELD_FLAG_ALIASES,
  PROVIDER_PROFILE_FIELD_FLAGS,
} from '@agent-device/contracts/remote';
import type { ProviderProfileField } from '@agent-device/contracts/provider-profile-fields';
import type { FlagDefinition } from './flag-types.ts';

export const PROVIDER_PROFILE_FIELDS = Object.freeze(
  Object.keys(PROVIDER_PROFILE_FIELD_FLAGS) as ProviderProfileField[],
);

type ProviderFlagSpec = { usageDescription: string } & (
  | { type: 'string'; argument: string }
  | { type: 'boolean'; argument?: never }
  | { type: 'enum'; enumValues: readonly string[] }
);

const PROVIDER_FLAG_SPECS: Record<ProviderProfileField, ProviderFlagSpec> = {
  providerApp: {
    type: 'string',
    argument: '<ref-or-path>',
    usageDescription:
      'Cloud provider app reference or local app path used when creating hosted WebDriver sessions',
  },
  providerOsVersion: {
    type: 'string',
    argument: '<version>',
    usageDescription: 'Provider OS version. Use --os to select a DeviceRouter offering',
  },
  providerDeviceType: {
    type: 'enum',
    enumValues: PROVIDER_DEVICE_TYPES,
    usageDescription:
      'TestMu AI device pool: real devices or virtual devices (emulators and simulators). Defaults to virtual',
  },
  providerProject: {
    type: 'string',
    argument: '<name>',
    usageDescription: 'Hosted cloud provider project label',
  },
  providerBuild: {
    type: 'string',
    argument: '<name>',
    usageDescription: 'Hosted cloud provider build label',
  },
  providerSessionName: {
    type: 'string',
    argument: '<name>',
    usageDescription: 'Hosted cloud provider session label',
  },
  providerDeviceOrientation: {
    type: 'enum',
    enumValues: PROVIDER_DEVICE_ORIENTATIONS,
    usageDescription:
      'Screen orientation a hosted cloud provider session starts in. Set this rather than rotating after launch: a session that boots landscape renders login webviews landscape',
  },
  providerGeoLocation: {
    type: 'string',
    argument: '<country>',
    usageDescription: 'Hosted cloud provider IP geolocation country code, for example US',
  },
  providerTimezone: {
    type: 'string',
    argument: '<zone>',
    usageDescription: 'Hosted cloud provider device time zone, for example New_York',
  },
  providerAppiumVersion: {
    type: 'string',
    argument: '<version>',
    usageDescription:
      'Hosted cloud provider Appium server version, for example 3.2.0. Without it each provider starts its own default (Appium 1.x on BrowserStack)',
  },
  providerLanguage: {
    type: 'string',
    argument: '<language>',
    usageDescription: 'Hosted cloud provider app language, for example Fr',
  },
  providerLocale: {
    type: 'string',
    argument: '<locale>',
    usageDescription: 'Hosted cloud provider device locale, for example Fr',
  },
  providerNetworkProfile: {
    type: 'string',
    argument: '<profile>',
    usageDescription:
      'Hosted cloud provider named network condition profile, for example 4g-lte-advanced-good. Mutually exclusive with --provider-custom-network',
  },
  providerCustomNetwork: {
    type: 'string',
    argument: '<shape>',
    usageDescription:
      'Hosted cloud provider custom network shape. Mutually exclusive with --provider-network-profile',
  },
  providerNoResignApp: {
    type: 'boolean',
    usageDescription:
      'iOS only: keep an Enterprise-signed app as uploaded instead of letting the provider re-sign it, which strips entitlements such as push notifications',
  },
  providerNetworkLogs: {
    type: 'boolean',
    usageDescription:
      'Limrun: capture session network traffic; artifacts and close write it as a HAR file on the daemon host and print its path and any capture failures; after a remote or proxy close, they also print the id of a redacted download if one could be prepared. Pass --provider-network-hosts with your app API hosts. Captured traffic exits through the daemon host, the HAR on the daemon host holds raw headers and bodies, certificate-pinned hosts and HTTPS hosts without HTTP/2 fail to connect, and DNS-over-HTTPS bypasses the capture',
  },
  providerNetworkHosts: {
    type: 'string',
    argument: '<list>',
    usageDescription:
      'With --provider-network-logs: comma-separated hosts to capture, such as your app API hosts (exact hosts, wildcards like *.example.com, or localhost:<port> routes). Replaces the noisy default of common public domains plus localhost:8081',
  },
  providerEgressHosts: {
    type: 'string',
    argument: '<list>',
    usageDescription:
      'Limrun: route only these comma-separated hosts (exact hosts, wildcards like *.example.com, or localhost:<port> routes; at most 64 domains) through the daemon host, without inspection or a HAR file. Traffic exits from the machine running the daemon, which must stay connected, and DNS-over-HTTPS in the app bypasses the routing. Cannot be combined with --provider-network-logs',
  },
  awsProjectArn: {
    type: 'string',
    argument: '<arn>',
    usageDescription: 'AWS Device Farm project ARN for hosted WebDriver sessions',
  },
  awsDeviceArn: {
    type: 'string',
    argument: '<arn>',
    usageDescription: 'AWS Device Farm device ARN for hosted WebDriver sessions',
  },
  awsAppArn: {
    type: 'string',
    argument: '<arn>',
    usageDescription: 'AWS Device Farm app ARN attached to hosted remote access sessions',
  },
  awsRegion: {
    type: 'string',
    argument: '<region>',
    usageDescription: 'AWS region for Device Farm API calls',
  },
  awsInteractionMode: {
    type: 'enum',
    enumValues: ['INTERACTIVE', 'NO_VIDEO', 'VIDEO_ONLY'],
    usageDescription: 'AWS Device Farm remote access interaction mode',
  },
};

function providerProfileFlag(key: ProviderProfileField): FlagDefinition {
  const name = PROVIDER_PROFILE_FIELD_FLAGS[key];
  const spec = PROVIDER_FLAG_SPECS[key];
  const argument = spec.type === 'enum' ? spec.enumValues.join('|') : spec.argument;
  return {
    key,
    names: [name, ...(PROVIDER_PROFILE_FIELD_FLAG_ALIASES[key] ?? [])],
    type: spec.type,
    ...(spec.type === 'enum' ? { enumValues: spec.enumValues } : {}),
    usageLabel: argument ? `${name} ${argument}` : name,
    usageDescription: spec.usageDescription,
    projectConfig: false,
    recorded: false,
  };
}

export const CONNECTION_FLAG_DEFINITIONS: readonly FlagDefinition[] = [
  {
    key: 'config',
    names: ['--config'],
    type: 'string',
    usageLabel: '--config <path>',
    usageDescription:
      'Load CLI defaults from a specific config file (required for connection/provider defaults outside user config)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'remoteConfig',
    names: ['--remote-config'],
    type: 'string',
    usageLabel: '--remote-config <path>',
    usageDescription: 'Load remote host + Metro workflow settings from a specific profile file',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'stateDir',
    names: ['--state-dir'],
    type: 'string',
    usageLabel: '--state-dir <path>',
    usageDescription:
      'Daemon state directory (defaults to ~/.agent-device for packages, or a worktree-scoped dev dir from source)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'daemonBaseUrl',
    names: ['--daemon-base-url'],
    type: 'string',
    usageLabel: '--daemon-base-url <url>',
    usageDescription:
      'Explicit remote HTTP daemon base URL. Skips local daemon startup. Health checks count toward the command timeout.',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'daemonAuthToken',
    names: ['--daemon-auth-token'],
    type: 'string',
    usageLabel: '--daemon-auth-token <token>',
    usageDescription:
      'Remote HTTP daemon or proxy auth token (sent as request token and bearer header)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'daemonTransport',
    names: ['--daemon-transport'],
    type: 'enum',
    enumValues: ['auto', 'socket', 'http'],
    usageLabel: '--daemon-transport auto|socket|http',
    usageDescription: 'Daemon client transport preference',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'daemonServerMode',
    names: ['--daemon-server-mode'],
    type: 'enum',
    enumValues: ['socket', 'http', 'dual'],
    usageLabel: '--daemon-server-mode socket|http|dual',
    usageDescription: 'Daemon server mode used when spawning daemon',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'proxyHost',
    names: ['--host'],
    type: 'string',
    usageLabel: '--host <host>',
    usageDescription: 'Proxy: host interface to bind (default: 127.0.0.1)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'proxyPort',
    names: ['--port'],
    type: 'int',
    min: 1,
    max: 65535,
    usageLabel: '--port <port>',
    usageDescription: 'Proxy: TCP port to bind (default: 0, choose a free port)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'publicOrigin',
    names: ['--public-origin'],
    type: 'string',
    usageLabel: '--public-origin <origin>',
    usageDescription: 'Proxy: public HTTP(S) origin for upload tickets',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'mcpStructured',
    names: ['--structured'],
    type: 'boolean',
    usageLabel: '--structured',
    usageDescription:
      'MCP: advertise tool output schemas and return structuredContent; results are text only by default',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'tenant',
    names: ['--tenant'],
    type: 'string',
    usageLabel: '--tenant <id>',
    usageDescription: 'Tenant scope identifier for isolated daemon sessions',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'sessionIsolation',
    names: ['--session-isolation'],
    type: 'enum',
    enumValues: ['none', 'tenant'],
    usageLabel: '--session-isolation none|tenant',
    usageDescription: 'Session isolation strategy (tenant prefixes session namespace)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'runId',
    names: ['--run-id'],
    type: 'string',
    usageLabel: '--run-id <id>',
    usageDescription: 'Run identifier used for tenant lease admission checks',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'leaseId',
    names: ['--lease-id'],
    type: 'string',
    usageLabel: '--lease-id <id>',
    usageDescription: 'Lease identifier bound to tenant/run admission scope',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'leaseBackend',
    names: ['--lease-backend'],
    type: 'enum',
    enumValues: LEASE_BACKENDS,
    usageLabel: `--lease-backend ${LEASE_BACKENDS.join('|')}`,
    usageDescription: 'Lease backend for remote tenant connection admission',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'reason',
    names: ['--reason'],
    type: 'string',
    usageLabel: '--reason <text>',
    usageDescription: 'Human-control hold reason a blocked agent sees (takeover hold)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'ttlMs',
    names: ['--ttl-ms'],
    type: 'int',
    min: 1000,
    max: 86_400_000,
    usageLabel: '--ttl-ms <ms>',
    usageDescription:
      'Human-control hold TTL in milliseconds, 1000 to 86400000 (takeover hold; default 60000)',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'provider',
    names: ['--provider'],
    type: 'string',
    usageLabel: '--provider <name>',
    usageDescription: 'Cloud provider name for provider-scoped commands',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'providerSessionId',
    names: ['--provider-session'],
    type: 'string',
    usageLabel: '--provider-session <id>',
    usageDescription: 'Cloud provider session id or ARN',
    projectConfig: false,
    recorded: false,
  },
  ...PROVIDER_PROFILE_FIELDS.map(providerProfileFlag),
  {
    key: 'force',
    names: ['--force', '--overwrite'],
    type: 'boolean',
    usageLabel: '--force, --overwrite',
    usageDescription: 'Force replacement of existing state',
    projectConfig: true,
    recorded: true,
  },
  {
    key: 'forget',
    names: ['--forget'],
    type: 'boolean',
    usageLabel: '--forget',
    usageDescription:
      'Disconnect: clear the named hosted connection locally. The rental may continue until its deadline',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'disconnectAll',
    names: ['--all'],
    type: 'boolean',
    usageLabel: '--all',
    usageDescription:
      'Disconnect: release every remote connection saved in the state directory, also a booking that a stopped connect left',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'clean',
    names: ['--clean'],
    type: 'boolean',
    usageLabel: '--clean',
    usageDescription: 'Daemon stop: remove retained runner processes and leases after stopping',
    projectConfig: true,
    recorded: false,
  },
  {
    key: 'noLogin',
    names: ['--no-login'],
    type: 'boolean',
    usageLabel: '--no-login',
    usageDescription: 'Connect: fail instead of starting implicit cloud login',
    projectConfig: true,
    recorded: false,
  },
  {
    key: 'vendor',
    names: ['--vendor'],
    type: 'string',
    usageLabel: '--vendor <id>',
    usageDescription: 'Connect cloud: choose a device vendor',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'maxMinutes',
    names: ['--max-minutes'],
    type: 'int',
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    usageLabel: '--max-minutes <minutes>',
    usageDescription:
      'Connect cloud: request a maximum session duration in minutes; the cloud service requires at least 5',
    projectConfig: false,
    recorded: false,
  },

  {
    key: 'maxUsd',
    names: ['--max-usd'],
    type: 'string',
    usageLabel: '--max-usd <decimal>',
    usageDescription:
      'Connect cloud and DeviceRouter builds: cap the charge in USD, for example 0.50',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'appUrl',
    names: ['--app-url'],
    type: 'string',
    usageLabel: '--app-url <url>',
    usageDescription: 'Connect cloud: preload an app from an HTTPS archive',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'needs',
    names: ['--needs'],
    type: 'string',
    usageLabel: '--needs <capability,...>',
    usageDescription: 'Connect cloud: require each of these comma-separated capabilities',
    projectConfig: false,
    recorded: false,
  },

  {
    key: 'showViewer',
    names: ['--show-viewer'],
    type: 'boolean',
    usageLabel: '--show-viewer',
    usageDescription: 'Connect cloud: open the live viewer in the browser',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'live',
    names: ['--live'],
    type: 'boolean',
    usageLabel: '--live',
    usageDescription: 'Connect list: request fresh vendor availability from the cloud session API',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'form',
    names: ['--form'],
    type: 'string',
    usageLabel: '--form <form>',
    usageDescription:
      'Connect cloud list: show only devices of this form, for example phone or tablet',
    projectConfig: false,
    recorded: false,
  },
  {
    key: 'sessionLock',
    names: ['--session-lock'],
    type: 'enum',
    enumValues: ['reject', 'strip'],
    usageLabel: '--session-lock reject|strip',
    usageDescription:
      'Lock bound-session device routing for this CLI invocation and nested batch steps; strip drops conflicting platform/scope selectors only, and a selector naming a different device always fails',
    projectConfig: true,
    recorded: false,
  },
];
