import type { ScreenshotRuntimeOptions } from '@agent-device/contracts/capture';
import type { GestureCommandInput } from '@agent-device/contracts/gesture-plan-types';
import type { SettingsMutation } from '@agent-device/contracts/settings';
import type { RuntimeOperationFact } from '@agent-device/contracts/platform-runtime';
import type { RuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';
import type { ReasonTable } from '@agent-device/kernel/errors';
import type { CliFlags } from '@agent-device/contracts/command';
import type { ProviderRuntimeFacets } from '@agent-device/contracts/device';
import type { AttachmentInput, CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import type { PluginDormancy } from '@agent-device/contracts/plugin-inventory';
import type {
  ConnectionProviderCapabilities,
  ProviderConnectionVerification,
  RemoteConfigProfile,
} from '@agent-device/contracts/remote';
import type { PlatformContribution } from './platform.ts';
import type { ProviderPluginHost } from './host.ts';
import type { ReplayBackendContribution, ReplayExecutionContribution } from './replay-backend.ts';

/**
 * Why a provider plugin was refused: discovery, validation, the store, and the registry all
 * answer from this one table.
 */
export const PLUGIN_REASONS = {
  // Two plugins claim one provider id, or a plugin claims an id that routing or a built-in provider owns.
  duplicateProvider: { reason: 'duplicate_provider' },
  // Two plugins claim the same replay backend.
  duplicateReplayBackend: { reason: 'duplicate_replay_backend' },
  // The cloud session's provider package does not supply the requested replay backend.
  hostedReplayUnavailable: { reason: 'hosted_replay_unavailable', commands: ['replay', 'test'] },
  // A request tries to load a plugin after the registry closed.
  registryClosed: { reason: 'plugin-registry-closed' },
  // The package exports no plugin entry or declares no provider contract this build can load.
  incompatiblePlugin: { reason: 'incompatible_plugin' },
  // The plugin's metadata or code could not be read, resolved, or loaded.
  loadFailed: { reason: 'plugin_load_failed' },
  // The plugin's `setup(host)` threw, or registering what it returned failed.
  setupFailed: { reason: 'plugin_setup_failed' },
  // A plugin claims a provider id reserved for daemon routing, `cloud` or `proxy`.
  reservedProvider: { reason: 'reserved_provider' },
  // The plugin package or what its code returns breaks the plugin contract: an invalid package entry,
  // package version, provider id, credentials or connection, no default factory or `setup(host)`,
  // or a runtime or WebDriver descriptor that lacks a required field.
  invalidPlugin: { reason: 'invalid_plugin' },
  // A plugin declares an unsupported API version or omits its API metadata.
  incompatiblePluginApi: { reason: 'incompatible-plugin-api' },
  // The running Node version is below the minimum a plugin declares.
  nodeBelowFloor: { reason: 'node-below-floor' },
  // A platform contribution requires a platform host for setup.
  platformHostMissing: { reason: 'platform_host_missing' },
  // A replay backend claims an id reserved for native execution.
  reservedReplayBackend: { reason: 'reserved_replay_backend' },
  // Two plugins claim the same platform family.
  duplicatePlatform: { reason: 'duplicate_platform' },
  // Two plugins claim the same replay execution id.
  duplicateReplayExecution: { reason: 'duplicate_replay_execution' },
} as const satisfies ReasonTable<'plugins'>;

/** One {@link PLUGIN_REASONS} spelling a plugin refusal may carry. */
export type PluginFailureReason = (typeof PLUGIN_REASONS)[keyof typeof PLUGIN_REASONS]['reason'];

/** The plugin contract version this module defines. Version 2 had no compatibility shim. */
export const PLUGIN_API_VERSION = 3;

/** Provider ids that name daemon routing; no plugin can claim either of them. */
export const ROUTING_PROVIDER_IDENTITIES: readonly string[] = ['cloud', 'proxy'];

/**
 * The environment variables a plugin reads credentials from. The host fingerprints their values to
 * refuse a lease when the shell holds different credentials than the daemon started with. List
 * nothing for credentials the embedder passes as factory options.
 */
export type PluginCredentials = Readonly<{
  variables: readonly string[];
  /** Narrows `variables` to what a lease on one backend reads, such as `android-instance`. */
  byBackend?: Readonly<Record<string, readonly string[]>>;
}>;

export type PluginConnectionContext = Readonly<{
  flags: CliFlags;
  stateDir: string;
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The saved run for the same provider and session on a non-forced reconnect. */
  previousRunId?: string;
  /** The same host `setup` receives, built from this call's `env`; no runtime is set up. */
  host: ProviderPluginHost;
}>;

export type PluginConnectionResolution = {
  profile: RemoteConfigProfile;
  extraFlags?: Partial<CliFlags>;
};

type PluginProfileInput =
  | { kind: 'settings'; value: SettingsMutation }
  | { kind: 'gesture'; value: GestureCommandInput }
  | { kind: 'screenshot'; value: ScreenshotRuntimeOptions };

/** What `agent-device connect <provider>` asks the plugin; the host owns the connection state. */
export type PluginConnection = Readonly<{
  /** Local provider capabilities; `requiresRemoteDaemon` must be false. */
  capabilities: ConnectionProviderCapabilities;
  /** May refuse a known unsupported input. Unspecified operations require device admission. */
  profileFacts?(
    platform: NonNullable<CliFlags['platform']>,
    input?: PluginProfileInput,
  ): Promise<Partial<Record<RuntimeOperationName, RuntimeOperationFact>>>;
  resolve(
    context: PluginConnectionContext,
  ): Promise<PluginConnectionResolution> | PluginConnectionResolution;
  verify(
    context: Pick<PluginConnectionContext, 'flags' | 'env' | 'host'>,
  ): Promise<ProviderConnectionVerification>;
}>;

export type PluginProviderRuntime = Readonly<ProviderRuntimeFacets>;

export type PluginPlatformModule = Readonly<{
  owner: Readonly<{ kind: 'provider-runtime'; provider: string; instance: string }>;
  loadRuntime(...args: never[]): Promise<unknown>;
}>;

/** A provider runtime the plugin builds itself. */
export type PluginRuntimeSetup = Readonly<{
  dormant?: never;
  runtime: PluginProviderRuntime;
  platformModule: PluginPlatformModule;
  /** Called once when the daemon shuts the plugin down, after `runtime.shutdown()`. */
  dispose?(): Promise<void> | void;
}>;

/** Keeps the provider claim when a prerequisite is absent, without starting a runtime. */
export type PluginDormantSetup = Readonly<{ dormant: PluginDormancy }>;

/**
 * How a provider drives a session that a cloud service booked. Core validates the booking and passes
 * the same {@link AttachmentInput} to both members. The registry calls `bind` instead of `setup`.
 */
export type HostedAttachmentSupport = Readonly<{
  /**
   * `direct` asks the cloud service for the attachment that sends this provider's calls straight to
   * the vendor, with the vendor URLs in `data`.
   */
  attachMode?: 'direct';
  /**
   * The platforms this provider can attach. Without it, core offers the plugin for `ios` and
   * `android` only.
   */
  platforms?: readonly CloudPlatform[];
  /**
   * The provider never stops an idle booked device. Core then keeps the session until its credential
   * ends, at the latest at the booking deadline, instead of for the idle window.
   */
  keepsIdleDevice?: boolean;
  /**
   * Validates the input without I/O and returns the facts core cannot read from the booking: the
   * target, and `assignment`, a stable identity of the assigned device built from nonsecret `data`.
   * A renewal must answer with the same assignment. Throw a typed error for input this provider
   * cannot drive.
   */
  inspect(input: AttachmentInput): Readonly<{ target: 'mobile' | 'tv'; assignment: string }>;
  /**
   * Builds the runtime for the booked device from the input alone: no ambient credentials, no
   * network I/O, and no device allocation. The runtime never starts or ends a rental. The registry
   * owns `runtime.shutdown()` and `dispose()`.
   */
  bind(
    host: ProviderPluginHost,
    input: AttachmentInput,
  ): Promise<PluginRuntimeSetup> | PluginRuntimeSetup;
}>;

export type BuildRequest = Readonly<{
  buildId: string;
  sourceDir: string;
  projectDir: string;
  platform: 'ios';
  target?: string;
  configuration?: 'debug' | 'release';
  /** The text of `--xcode`, only for a builder that declares `xcode`. */
  xcodeVersion?: string;
  /**
   * The vendor must enforce this limit on the build even if the client loses contact.
   * Queueing and preparation may add time. A builder whose vendor cannot enforce the limit must
   * refuse the request before it contacts the vendor, with AppError.details.dispatched set to 'no'.
   * A timer in the builder does not replace the vendor's limit.
   */
  maxMinutes: number;
  outDir: string;
}>;

export const BUILDER_STAGES = [
  'uploading',
  'queued',
  'preparing',
  'compiling',
  'downloading',
] as const;

export type BuildContext = Readonly<{
  /** Only the explicitly selected account key, under AGENT_DEVICE_BUILD_KEY. */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * The variables that the caller named, only for a builder that declares `variables`. Put them in
   * the environment of dependency install and compile, and nowhere else: no command text, file or
   * label. Each value can be a secret, so never log it.
   */
  variables?: Readonly<Record<string, string>>;
  /** After abort the CLI waits up to 10 seconds for the builder to stop compute and report ended(). */
  signal: AbortSignal;
  /** End the previous stage. Supply a name to start the next observed stage. */
  stage?(name?: (typeof BUILDER_STAGES)[number]): void;
  /** Report progress and retained files separately from compute. Never log credentials. */
  log(line: string): void;
  /** Report the vendor identity once, including while queued. */
  started(job: Readonly<{ id: string }>): void;
  /** Confirm that compute and billing have stopped, including on cancellation. */
  ended(): void;
}>;

/** One build machine that the host rents and ends. The token is a secret: never log it. */
export type BuildMachine = Readonly<{ apiUrl: string; token: string }>;

export type MachineBuildRequest = Omit<BuildRequest, 'maxMinutes'>;

/** `xcodeVersion` is the version that the build selected for `BuildRequest.xcodeVersion`. */
type BuildOutput = Readonly<{ artifactPath: string; xcodeVersion?: string }>;

/** Builds on the machine and returns the app. Stop work when the signal aborts. Never end the machine. */
export type MachineBuild = (
  machine: BuildMachine,
  context: Pick<BuildContext, 'signal' | 'stage' | 'log' | 'variables'>,
) => Promise<BuildOutput>;

export type BuildSupport = Readonly<{
  /**
   * Later CLI versions may add platforms and values. Before contacting the vendor,
   * refuse any platform, field or value the builder does not support. Send only sourceDir.
   * Return a regular file directly inside outDir with a file extension that matches its contents.
   * Only a definite refusal before a job starts may set AppError.details.dispatched to 'no'.
   */
  run(request: BuildRequest, context: BuildContext): Promise<BuildOutput>;
  /**
   * Declares that the builder can work on a machine the host owns, without an account key.
   * Check the staged project here and refuse what the builder cannot build, because no machine
   * exists yet. The host rents one only after this returns. The file rules of `run` apply.
   */
  prepareOnMachine?(request: MachineBuildRequest): Promise<MachineBuild>;
  /** Declares that every build passes on `BuildContext.variables`. Without it, the host refuses them. */
  variables?: true;
  /** Declares that every build selects `BuildRequest.xcodeVersion`. Without it, the host refuses it. */
  xcode?: true;
}>;

/** Offers devices, and optionally builds: declares an id and builds a runtime with a provider host. */
export type DeviceProviderContribution = Readonly<{
  kind: 'provider';
  /** Lowercase id; `cloud` and `proxy` are reserved routing identities. */
  provider: string;
  credentials: PluginCredentials;
  connection?: PluginConnection;
  build?: BuildSupport;
  /** Lets core drive a cloud-booked session through this provider. */
  hostedAttachment?: HostedAttachmentSupport;
  /** Builds the runtime or reports an absent prerequisite. Keep it free of network I/O and device allocation. */
  setup(
    host: ProviderPluginHost,
  ): Promise<PluginRuntimeSetup | PluginDormantSetup> | PluginRuntimeSetup | PluginDormantSetup;
}>;

/**
 * Offers builds without devices. `agent-device build --builder <provider>` runs it; the daemon sets
 * nothing up for it. It declares no `credentials`, because those guard a device lease: a build gets
 * its account key in {@link BuildContext}.
 */
type BuildOnlyProviderContribution = Readonly<{
  kind: 'provider';
  /** Lowercase id; `cloud` and `proxy` are reserved routing identities. */
  provider: string;
  build: BuildSupport;
  credentials?: never;
  connection?: never;
  hostedAttachment?: never;
  setup?: never;
}>;

/** A `provider` contribution claims one provider id for devices, for builds, or for both. */
export type ProviderContribution = DeviceProviderContribution | BuildOnlyProviderContribution;

export type {
  MacOsPlatformLeafContribution,
  PlatformBackgroundProcess,
  PlatformContribution,
  PlatformHost,
  PlatformInteractiveProcess,
  PlatformOutputSink,
  PlatformSetup,
} from './platform.ts';

/** One independently activated claim a plugin declares. New kinds need an explicit decision. */
export type Contribution =
  | ProviderContribution
  | PlatformContribution
  | ReplayBackendContribution
  | ReplayExecutionContribution;

/**
 * The object a plugin factory returns: the contract version plus every contribution the package
 * claims. Each contribution activates and cleans up independently of the others. A package that
 * declares a single kind may narrow `C` (e.g. to `DeviceProviderContribution`) so its published types
 * stay within that kind's branch of the union.
 */
export type AgentDevicePlugin<C extends Contribution = Contribution> = Readonly<{
  apiVersion: typeof PLUGIN_API_VERSION;
  contributes: readonly [C, ...C[]];
}>;

/**
 * A plugin whose only contribution is a `provider` claim that offers devices. Provider packages
 * declare this as the factory return type so their published declarations stay within that branch
 * of the union.
 */
export type ProviderOnlyPlugin = AgentDevicePlugin<DeviceProviderContribution>;
