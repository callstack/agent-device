// The public API vocabulary for app install, deploy, open, close and inventory.

import type { AppsFilter } from './app-inventory.ts';
import type {
  LaunchConfirmationAbsent,
  LaunchConfirmationClientOutcome,
  RuntimeHintWriteReason,
} from './application-lifecycle-runtime.ts';
import type { JsonObject } from './json.ts';
import type { SessionSurface } from './session-surface.ts';
import type { TargetShutdownResult } from './target-shutdown-contract.ts';
import type {
  DaemonInstallSource,
  ResponseCoordinates,
  ScriptDeliveryFailure,
  SessionRuntimeHints,
} from '@agent-device/kernel/contracts';
import type { DaemonError } from '@agent-device/kernel/errors';
import type { PublicPlatform } from '@agent-device/kernel/device';
import type {
  AgentDeviceIdentifiers,
  AgentDeviceRequestOverrides,
  AgentDeviceSelectionOptions,
  DeviceCommandBaseOptions,
} from './client-connection.ts';
import type { AgentDeviceSessionDevice, StartupPerfSample } from './client-device-view.ts';
import type { LeaseDeviceSpec } from './client-lease.ts';
import type { PostGestureStabilizationOptions } from './client-gesture.ts';

export type DeviceSelectionReason =
  | 'explicit-selector'
  | 'existing-session'
  | 'single-booted-local'
  | 'single-bootable-local'
  | 'single-app-installed-local'
  /** `boot --pick newest` or an iOS open chose among equally preferred, shut-down local devices. */
  | 'newest-bootable-local'
  | 'preferred-local'
  | 'single-provider-device';

export type DeviceSelectionSource = 'session' | 'local' | 'provider';

/** Deterministic device-selection evidence shared by daemon responses and the published client. */
export type DeviceSelectionMetadata = {
  reason: DeviceSelectionReason;
  source: DeviceSelectionSource;
  candidateCount: number;
  /** Whether this request booted a previously stopped local virtual target during open. */
  bootOccurred: boolean;
};

export type AppInstallOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions &
  Omit<LeaseDeviceSpec, 'deviceNeeds'> & {
    app?: string;
    appPath: string;
  };

export type AppDeployOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions &
  Omit<LeaseDeviceSpec, 'deviceNeeds'> & {
    app: string;
    appPath: string;
  };

export type AppDeployResult = {
  app: string;
  appPath: string;
  platform: PublicPlatform;
  appId?: string;
  bundleId?: string;
  package?: string;
  identifiers: AgentDeviceIdentifiers;
};

export type AppOpenOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions &
  Omit<LeaseDeviceSpec, 'deviceNeeds'> &
  PostGestureStabilizationOptions & {
    app?: string;
    url?: string;
    surface?: SessionSurface;
    activity?: string;
    voice?: boolean;
    launchConsole?: string;
    launchArgs?: string[];
    relaunch?: boolean;
    /** Startup budget in milliseconds: bounds the Simulator boot wait on a cold device. */
    timeoutMs?: number;
    /**
     * Wait 100-120000 ms for a busy device or expired session cleanup. Return DEVICE_IN_USE if
     * still busy. Claims from other workspaces fail at once. This extends the command timeout.
     */
    waitMs?: number;
    // Editor documentation for a public type: a `.d.ts` is read where no
    // FlagDefinition resolves, and nothing generates these docs. It is not a second
    // statement of what the option does — it is the option's ONE declaration (the
    // `--no-snapshot` FlagDefinition's `inputDescription`) verbatim, pinned to it by
    // `commands/command-input-option-field.test.ts`.
    /**
     * Set false to skip the interactive snapshot that an open with an app, URL, surface, or
     * relaunch returns. Use it when the caller discards the tree.
     */
    snapshot?: boolean;
    saveScript?: boolean | string;
    /** #1258: overwrite an existing --save-script target instead of refusing. Alias: --overwrite. */
    force?: boolean;
    metroReverse?: boolean;
    testIme?: boolean;
    noRecord?: boolean;
    runtime?: SessionRuntimeHints;
  };

export type AppOpenResult = AppOpenResultBase &
  // The same discriminated report the platform outcome carries: a seen confirmation pairs its
  // reason, and only the absent arm can name a probe step that could not read one. The extra arm
  // covers a daemon whose reason this client does not recognize, which answers `unanswered`
  // without one.
  (LaunchConfirmationClientOutcome | LaunchConfirmationAbsent);

type AppOpenResultBase = {
  metroForwardedPort?: number;
  /** The app's dev-server preferences were not written; it reaches Metro on its default port. */
  metroPreferencesNotWritten?: { reason: RuntimeHintWriteReason };
  session: string;
  warnings?: string[];
  /**
   * ADR 0016 (#4564): a remote recording's first script version was not delivered. The open kept
   * its success, so the caller file may hold no script at all, or an older one.
   */
  scriptDeliveryFailure?: ScriptDeliveryFailure;
  sessionStateDir?: string;
  runnerLogPath?: string;
  requestLogPath?: string;
  eventLogPath?: string;
  appName?: string;
  appBundleId?: string;
  appId?: string;
  /** Android: the app's launcher activities other than the opened one. `activity` opens one. */
  otherLauncherActivities?: string[];
  startup?: StartupPerfSample;
  runtime?: SessionRuntimeHints;
  selection?: DeviceSelectionMetadata;
  device?: AgentDeviceSessionDevice;
  /**
   * Initial interactive snapshot captured immediately after an open with an
   * app, URL, surface, or relaunch (unless `snapshot: false`), composed from the same snapshot-runtime dispatch
   * `agent-device snapshot -i` uses. It stays loosely typed rather than reusing
   * `CaptureSnapshotResult` because the daemon-side composition does not attach
   * client-only fields like `identifiers`.
   */
  snapshot?: Record<string, unknown>;
  /** The unit of `snapshot`'s geometry, present when the open asked for `coordinateUnit: 'dp'`. */
  coordinates?: ResponseCoordinates;
  /**
   * Present when the session opened successfully but the
   * composed initial snapshot capture failed. Carries the FULL daemon error
   * shape (code, message, hint, details, diagnosticId, logPath) so recovery
   * guidance survives to the caller; the session itself is open and usable —
   * a `warnings` entry says so and points at `snapshot -i`.
   */
  initialSnapshotError?: DaemonError;
  identifiers: AgentDeviceIdentifiers;
};

export type AppCloseOptions = AgentDeviceRequestOverrides & {
  app?: string;
  shutdown?: boolean;
  saveScript?: boolean | string;
  /** #1258: overwrite an existing --save-script target instead of refusing. Alias: --overwrite. */
  force?: boolean;
};

export type AppCloseResult = {
  session: string;
  closedApp?: string;
  shutdown?: TargetShutdownResult;
  /**
   * #1258: absolute path of the committed session/healed script when this close
   * published one (`close --save-script`, or a repair-armed session's finalize)
   * — so a client that requested publication learns where the file landed.
   */
  savedScript?: string;
  /** ADR 0016 (#4564): the close's response warnings, kept so a lost final script is read, not skipped. */
  warnings?: string[];
  /**
   * ADR 0016 (#4564): the final script of a remote recording was not delivered. The close kept its
   * success, so this is the only channel that says the caller file still holds an older version.
   */
  scriptDeliveryFailure?: ScriptDeliveryFailure;
  identifiers: AgentDeviceIdentifiers;
};

export type AppInstallFromSourceOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions & {
    source: DaemonInstallSource;
    retainPaths?: boolean;
    retentionMs?: number;
  };

export type AppInstallFromSourceResult = {
  appName?: string;
  appId?: string;
  bundleId?: string;
  packageName?: string;
  launchTarget: string;
  installablePath?: string;
  archivePath?: string;
  materializationId?: string;
  materializationExpiresAt?: string;
  identifiers: AgentDeviceIdentifiers;
};

export type AppListOptions = AgentDeviceRequestOverrides &
  AgentDeviceSelectionOptions & {
    appsFilter?: AppsFilter;
  };

export type SpeakOptions = DeviceCommandBaseOptions & { text: string };
export type InjectAudioOptions = DeviceCommandBaseOptions & { audioBase64: string };
export type AppPushOptions = DeviceCommandBaseOptions & {
  app: string;
  payload: string | JsonObject;
};

export type AppPullOptions = DeviceCommandBaseOptions & {
  remotePath: string;
  localPath: string;
  appGroup: string;
  targetApp?: string;
};

export type AppUninstallOptions = DeviceCommandBaseOptions &
  Omit<LeaseDeviceSpec, 'deviceNeeds'> & {
    app: string;
  };

/** A missing package or bundle ID yields `wasInstalled: false`. An unknown display name can fail. */
export type AppUninstallResponse = {
  platform: PublicPlatform;
  app: string;
  message?: string;
} & ({ wasInstalled: true; appId: string } | { wasInstalled: false; appId?: never });

export type AppTriggerEventOptions = DeviceCommandBaseOptions & {
  event: string;
  payload?: JsonObject;
};

export type MaterializationReleaseOptions = AgentDeviceRequestOverrides & {
  materializationId: string;
};

export type MaterializationReleaseResult = {
  released: boolean;
  materializationId: string;
  identifiers: AgentDeviceIdentifiers;
};
