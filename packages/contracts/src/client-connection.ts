// The public API vocabulary for how a client reaches a daemon and selects a device.

import type {
  CoordinateUnit,
  DaemonLockPolicy,
  DaemonServerMode,
  DaemonTransportPreference,
  DaemonRequest,
  DaemonResponse,
  LeaseBackend,
  ResponseLevel,
  SessionIsolationMode,
  SessionRuntimeHints,
} from '@agent-device/kernel/contracts';
import type { DeviceTarget, PlatformSelector } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type {
  CloudProviderProfileFields,
  RemoteConnectionProfileFields,
} from './remote-config-fields.ts';

/**
 * The one daemon lifecycle a client config selects: `attach`. The transport connects to its registered
 * daemon without starting, replacing, retiring or timeout-killing it, including replay/test calls.
 * CLI/MCP can own a private daemon for one-shot replay/test; library client calls cannot.
 * A missing daemon fails with `details.reason: 'daemon-not-running'`; an incompatible one uses
 * `'daemon-incompatible'`.
 *
 * Use `ensureDaemon()` to start or replace a detached daemon explicitly. It refuses to replace a
 * daemon that holds another client's work.
 *
 * Independent of `daemonTransport`, `daemonServerMode` and `daemonBaseUrl`: a remote connection never
 * starts or retires a local daemon.
 */
export type DaemonLifecycle = 'attach';

/** What a client can learn about a daemon without talking to it: how it identifies itself on disk. */
export type DaemonIdentity = {
  pid: number;
  version?: string;
  /** `installed` for a published package, `checkout` for a source tree. */
  codeOrigin?: 'installed' | 'checkout';
  codeSignature?: string;
  processStartTime?: string;
};

/**
 * The one daemon instance a client is pinned to: its credentials and its process lifetime together.
 *
 * A pin is checked against the registered daemon before a request is dispatched, and the pinned
 * token is what authenticates the request — never a token discovered on the way. So a state
 * directory whose daemon was replaced fails with `details.reason: 'daemon-binding-mismatch'` instead
 * of sending a caller's work to a different instance, and a replacement that lands between that
 * check and the write is refused by the new instance's own token check. A pinned client never
 * starts, replaces, retires, or redirects a daemon.
 *
 * The token is a bearer capability for that instance: treat the object that carries it as a
 * credential, and keep it inside the host that owns the daemon.
 */
export type DaemonBinding = {
  /** The instance's daemon token, as its `daemon.json` published it. */
  token: string;
  pid: number;
  /** The instance's process start time; a pid alone cannot tell a lifetime from its successor. */
  processStartTime: string;
};

export type EnsureDaemonOptions = {
  /** The state directory the daemon owns; defaults to `AGENT_DEVICE_STATE_DIR`, then the user default. */
  stateDir?: string;
  daemonTransport?: DaemonTransportPreference;
  daemonServerMode?: DaemonServerMode;
  /**
   * The environment and working directory to resolve settings with and to launch a daemon with,
   * instead of this process's own. Pass the same host to `createAgentDeviceClient(config, { host })`.
   *
   * It applies only at launch: a running daemon keeps the environment it started with. So a call
   * with `host` that would reuse a daemon it did not start fails with
   * `details.reason: 'daemon-launch-host-unapplied'` and leaves that daemon alone.
   */
  host?: HostEnvironment;
  /**
   * Called when this call started a daemon, before `ensureDaemon` returns. `missing` means no
   * usable daemon was registered; `incompatible` means a daemon this client cannot use was
   * replaced after it agreed to leave. `previous` is the daemon that was replaced, when there was
   * one: a `missing` start with a `previous` replaced a registered daemon that answered nothing,
   * either unreachable or hung and force-retired, or one that agreed to leave but outlasted its drain
   * and was force-retired.
   */
  onStart?: (reason: 'missing' | 'incompatible', previous?: DaemonIdentity) => void;
};

/** A reachable local daemon. It carries no credentials. */
export type DaemonConnection = {
  stateDir: string;
  daemon: DaemonIdentity;
  /** True when this call started the daemon. */
  started: boolean;
};

export type AgentDeviceDaemonTransportContext = {
  authToken?: string;
  /** See {@link DaemonBinding}. A client built with one sends this same pin on every request. */
  daemonBinding?: DaemonBinding;
  /**
   * Cancels this one in-flight request. A built-in transport that sees an abort destroys the
   * request's connection, which makes the daemon mark the request canceled; the promise rejects
   * with the typed canceled-request error. A custom transport that ignores the signal keeps its
   * own cancellation contract, and the client still rejects the caller's promise on abort.
   */
  signal?: AbortSignal;
};

export type AgentDeviceDaemonTransport = (
  req: Omit<DaemonRequest, 'token'>,
  context?: AgentDeviceDaemonTransportContext,
) => Promise<DaemonResponse>;

export type AgentDeviceClientConfig = RemoteConnectionProfileFields &
  CloudProviderProfileFields & {
    /**
     * See `DaemonLifecycle`. Only `'attach'` is accepted, and it is the default; the removed
     * `'managed'` value fails validation instead of starting a daemon.
     */
    daemonLifecycle?: DaemonLifecycle;
    /**
     * Pins this client to one daemon instance: every request addresses that instance, authenticates
     * with its token, and refuses a state directory whose daemon is any other instance. See
     * {@link DaemonBinding}.
     */
    daemonBinding?: DaemonBinding;
    /**
     * The fingerprint of the checked RPC target `connect` approved. The CLI sets it from the
     * connection record, and checked RPC then applies only to that exact target. SDK callers leave it
     * unset.
     */
    daemonRpcTarget?: string;
    session?: string;
    lockPolicy?: DaemonLockPolicy;
    lockPlatform?: PlatformSelector;
    requestId?: string;
    sessionIsolation?: SessionIsolationMode;
    leaseBackend?: LeaseBackend;
    leaseTtlMs?: number;
    runtime?: SessionRuntimeHints;
    cwd?: string;
    debug?: boolean;
    cost?: boolean;
    responseLevel?: ResponseLevel;
    /**
     * The unit screen geometry is read and written in; default `native`. `dp` makes an Android
     * session publish rects, viewports, keyboard frames, and result points in density-independent
     * pixels and read every point, distance, and pixel amount a request carries in dp too. The
     * daemon converts at its edge, so `.ad` recordings keep physical pixels. A converted response
     * names its unit in `coordinates`. The client refuses a dp call to a daemon that does not
     * report `android-dp-coordinates` before sending, with `dp_coordinates_unsupported`. Apple
     * platforms and the web publish their native unit.
     */
    coordinateUnit?: CoordinateUnit;
    /**
     * With `coordinateUnit: 'dp'`, the `pixelDensity` of an earlier `coordinates` label. The daemon
     * converts with it only when it cannot measure the density itself: on a hosted Android device
     * (Limrun, BrowserStack, TestMu AI, Revyl), a dp point is refused without it.
     */
    coordinateDensity?: number;
    iosXctestrunFile?: string;
    iosXctestDerivedDataPath?: string;
    iosXctestEnvDir?: string;
  };

export type AgentDeviceRequestOverrides = Pick<
  AgentDeviceClientConfig,
  | 'session'
  | 'lockPolicy'
  | 'lockPlatform'
  | 'requestId'
  | 'daemonBaseUrl'
  | 'daemonAuthToken'
  | 'daemonTransport'
  | 'daemonServerMode'
  | 'tenant'
  | 'sessionIsolation'
  | 'runId'
  | 'leaseId'
  | 'leaseBackend'
  | 'leaseProvider'
  | 'deviceKey'
  | 'clientId'
  | 'providerApp'
  | 'providerOsVersion'
  | 'providerDeviceType'
  | 'providerProject'
  | 'providerBuild'
  | 'providerSessionName'
  | 'providerDeviceOrientation'
  | 'providerGeoLocation'
  | 'providerTimezone'
  | 'providerAppiumVersion'
  | 'providerLanguage'
  | 'providerLocale'
  | 'providerNetworkProfile'
  | 'providerCustomNetwork'
  | 'providerNoResignApp'
  | 'providerNetworkLogs'
  | 'providerNetworkHosts'
  | 'awsProjectArn'
  | 'awsDeviceArn'
  | 'awsAppArn'
  | 'awsRegion'
  | 'awsInteractionMode'
  | 'leaseTtlMs'
  | 'cwd'
  | 'debug'
  | 'cost'
  | 'responseLevel'
  | 'coordinateUnit'
  | 'coordinateDensity'
  | 'iosXctestrunFile'
  | 'iosXctestDerivedDataPath'
  | 'iosXctestEnvDir'
> & {
  /**
   * Cancels this one call. Already aborted: the call rejects without sending anything
   * (`details.dispatched: 'no'`). Aborted in flight: the request's connection closes, the daemon
   * marks the request canceled, and the promise rejects with the typed canceled-request error
   * (`details.reason: 'request_canceled'`). An abort is never a timeout: no runner sweep, no
   * daemon reset.
   *
   * The guarantee covers the daemon request, and the built-in transports enforce it; a custom
   * transport receives the signal on its context and may implement cancellation differently. One
   * phase runs outside it: a response-artifact download started after the response begins is not
   * canceled.
   */
  signal?: AbortSignal;
};

export type AgentDeviceIdentifiers = {
  session?: string;
  deviceId?: string;
  deviceName?: string;
  udid?: string;
  serial?: string;
  appId?: string;
  appBundleId?: string;
  package?: string;
};

export type AgentDeviceSelectionOptions = {
  platform?: PlatformSelector;
  target?: DeviceTarget;
  device?: string;
  udid?: string;
  serial?: string;
  iosSimulatorDeviceSet?: string;
  androidDeviceAllowlist?: string;
};

export type DeviceCommandBaseOptions = AgentDeviceRequestOverrides & AgentDeviceSelectionOptions;
