import type { AndroidAdbExecutor, AndroidAdbProvider } from './adb-executor.ts';

export type AndroidSnapshotHelperTransport = 'instrumentation' | 'persistent-session';
export type AndroidSnapshotCaptureMode = 'interactive-windows' | 'active-window';
export type AndroidSnapshotHelperInstallReason =
  | 'missing'
  | 'outdated'
  | 'newer'
  | 'mismatched'
  | 'unverifiable'
  | 'forced'
  | 'current'
  | 'skipped';

export const ANDROID_SNAPSHOT_HELPER_NAME = 'android-snapshot-helper';
export const ANDROID_SNAPSHOT_HELPER_PACKAGE = 'com.callstack.agentdevice.snapshothelper';
export const ANDROID_SNAPSHOT_HELPER_PROTOCOL = 'android-snapshot-helper-v1';
export const ANDROID_SNAPSHOT_HELPER_OUTPUT_FORMAT = 'uiautomator-xml';
// Keep common snapshots biased toward post-microinteraction reliability. The
// value is a max wait; callers that need immediate capture can explicitly pass 0.
export const ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_TIMEOUT_MS = 500;
export const ANDROID_SNAPSHOT_HELPER_SHORT_IDLE_TIMEOUT_MS = 100;
export const ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_QUIET_MS = 100;
export const ANDROID_SNAPSHOT_HELPER_COMMAND_OVERHEAD_MS = 5_000;
export const ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS = 5_000;
export const ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS = 30_000;
/** The app under test controls the text in helper output, so the host keeps at most this much. */
export const ANDROID_SNAPSHOT_HELPER_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/**
 * The `mode` argument that starts a persistent session, and the only one the host ever sends for one.
 * A helper build that does not implement it rejects the launch in `onStart`, before it binds
 * anything, so no launch can put an unverified build in session service (#4519).
 * `SessionPeerPolicy.java` carries the same value.
 */
export const ANDROID_SNAPSHOT_HELPER_SESSION_MODE = 'authenticated-session-v1';
/**
 * Prefix of the abstract device socket a session helper binds. The host owns the whole name and
 * declares it in the launch (`-e sessionSocket <name>`), so the helper binds what it is told and the
 * two ends cannot drift apart. The name carries no secret: the helper admits a connection only after
 * reading the forwarded peer's adbd uid via `LocalSocket.getPeerCredentials()`, before any command
 * byte is read, so the name is a routing label, not a credential, and nothing sensitive travels in
 * argv beyond it.
 */
export const ANDROID_SNAPSHOT_HELPER_SESSION_SOCKET_PREFIX = 'agentdevice-snapshot-helper-';

/**
 * Who releases the helper's persistent instrumentation session.
 *
 * `am instrument` force-stops whatever is already instrumenting the helper package, so a
 * `command`-scoped call stops the session when it finishes and the next helper call pays a fresh
 * `am instrument` start plus the UiAutomation connect wait. `daemon-session` hands that release to
 * session teardown (`stopSessionAndroidSnapshotHelper`), which every Android session runs, so
 * consecutive commands in one session share one warm helper. Device-scoped work stays `command` so
 * nothing squats UiAutomation once the command returns.
 */
export type AndroidHelperSessionScope = 'command' | 'daemon-session';

/** Threaded by every helper-backed read a session command performs (capture, viewport). */
export type AndroidHelperSessionOptions = { helperSessionScope?: AndroidHelperSessionScope };

export type { AndroidAdbExecutor } from './adb-executor.ts';

export type {
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperManifest,
} from './helper-artifacts.ts';

/** `current-only` uses an installed helper at the artifact's version and refuses to install one. */
export type AndroidSnapshotHelperInstallPolicy =
  | 'missing-or-outdated'
  | 'always'
  | 'never'
  | 'current-only';

export type AndroidSnapshotHelperInstallResult = {
  packageName: string;
  versionCode: number;
  installedVersionCode?: number;
  installedSha256?: string;
  installed: boolean;
  reason: AndroidSnapshotHelperInstallReason;
};

export type AndroidSnapshotHelperCaptureOptions = {
  adb: AndroidAdbExecutor;
  signal?: AbortSignal;
  adbProvider?: AndroidAdbProvider;
  deviceKey?: string;
  helperVersion?: string;
  helperVersionCode?: number;
  helperSha256?: string;
  packageName?: string;
  instrumentationRunner?: string;
  waitForIdleTimeoutMs?: number;
  waitForIdleQuietMs?: number;
  timeoutMs?: number;
  commandTimeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  emitChunks?: boolean;
  idleWait?: 'full' | 'short' | 'none';
  /** A read that reuses another caller's helper cannot retire or replace that session. */
  ownsHelperSession?: boolean;
  /**
   * This command checked the helper install just before it may start a session, so a session it
   * starts runs the verified artifact.
   */
  installAdmitted?: boolean;
};

export type AndroidSnapshotHelperMetadata = {
  helperApiVersion?: string;
  outputFormat: 'uiautomator-xml';
  waitForIdleTimeoutMs?: number;
  waitForIdleQuietMs?: number;
  timeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  rootPresent?: boolean;
  /** This capture cleared the platform accessibility node cache through UiAutomation.clearCache(). */
  cacheInvalidated?: boolean;
  captureMode?: AndroidSnapshotCaptureMode;
  windowCount?: number;
  /**
   * `AccessibilityWindowInfo` types of the listed windows the helper could not serialize because
   * reading their root returned null or threw; `windowCount` counts only the roots it did serialize.
   * Absent on an older helper.
   */
  missingRootWindowTypes?: number[];
  nodeCount?: number;
  truncated?: boolean;
  elapsedMs?: number;
  /** Physical pixels per dp of the captured display, as the helper's own `DisplayMetrics` say. */
  pixelDensity?: number;
  /**
   * The captured display's pixel extent, from the same `DisplayMetrics` read as `pixelDensity`
   * (#3182). Absent when the helper's display read answered with nothing usable — the absence a host
   * must read as unknown, never as a screen of zero size.
   */
  displayWidth?: number;
  displayHeight?: number;
  transport?: AndroidSnapshotHelperTransport;
  sessionReused?: boolean;
};

export type AndroidSnapshotHelperOutput = {
  xml: string;
  metadata: AndroidSnapshotHelperMetadata;
};
