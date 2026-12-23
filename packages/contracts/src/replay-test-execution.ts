import type { ReplaySuiteResult, ReplaySuiteTestFailed } from '@agent-device/contracts/replay';
import type { SnapshotDiagnosticsSummary } from '@agent-device/contracts/capture';
import type {
  ReplayTestProgressEvent,
  ReplayTestSuiteProgressEvent,
} from '@agent-device/contracts/progress';
import type { DeviceTarget, PlatformSelector } from '@agent-device/kernel/device';

/** Platforms a suite can target. Web is excluded. */
export type ReplayTestPlatform = Exclude<PlatformSelector, 'web'>;
export type ReplayTestTarget = DeviceTarget;

/**
 * Inputs to one suite run. The host selects the replay backend when it provides source inspection
 * and shard selection.
 */
export type ReplayTestSuiteRequest = Readonly<{
  /** Paths and globs to expand. Never empty; the adapter rejects an empty invocation. */
  inputs: readonly string[];
  cwd?: string;
  /** Correlation id for attempt identity and the default local suite invocation id. */
  requestId?: string;
  /** Host-owned invocation identity, independent of caller correlation. */
  suiteInvocationId?: string;
  /** Base session name that attempt sessions derive from. */
  sessionName: string;
  platformFilter?: PlatformSelector;
  artifactsDir?: string;
  failFast?: boolean;
  retries?: number;
  timeoutMs?: number;
  shard?: Readonly<{ mode: ReplayTestShardMode; count: number }>;
}>;

/**
 * The suite runner resolves errors as `failed` with a code, message and optional reason. It does not throw.
 * A completed suite can contain failed tests.
 */
export type ReplayTestSuiteOutcome =
  | Readonly<{ status: 'completed'; data: ReplaySuiteResult }>
  | Readonly<{
      status: 'failed';
      error: Readonly<{ code: string; message: string; reason?: string }>;
    }>;

/** The host inspects each source and supplies scheduling settings and a title for reporters. */
export type ReplayTestManifest = Readonly<{
  title?: string;
  device: Readonly<{
    /**
     * How the source determines its platform. This is what replaced the scheduler's old
     * `resolveReplayFormat(...) === 'maestro'` check: it needs to know whether a missing
     * platform means "the caller supplies it" or "this source declared nothing", never which
     * engine produced it.
     *
     * - `declared` — the source names a platform, and a `--platform` filter compares against it;
     * - `caller-bound` — the format leaves platform to the caller (Maestro), so a filter runs it;
     * - `unspecified` — the source declared none, so a filter skips it as unmatched.
     */
    platform:
      | Readonly<{ kind: 'declared'; value: ReplayTestPlatform }>
      | Readonly<{ kind: 'caller-bound' }>
      | Readonly<{ kind: 'unspecified' }>;
    target?: ReplayTestTarget;
  }>;
  attemptDefaults?: Readonly<{
    timeoutMs?: number;
    retries?: number;
  }>;
}>;

/** One source the host found and inspected, ready for scheduler filtering policy. */
export type ReplayTestSource = Readonly<{
  path: string;
  manifest: ReplayTestManifest;
  /**
   * Opaque entry text the host already read, always written into the attempt directory; `path` is
   * never opened.
   */
  sourceText: string;
}>;

/**
 * Inspect the sources the caller expanded and sent as text. The scheduler filters by platform,
 * classifies skipped tests, and reports when nothing matches.
 */
export type ReplayTestDiscoverSources = () => readonly ReplayTestSource[];

/** One step reported by the replay engine during this attempt. */
export type ReplayTestAttemptStep = {
  index: number;
  total: number;
  command?: string;
  value?: string;
};

export type ReplayTestAttemptStepSink = (step: ReplayTestAttemptStep) => void;

/** Error details published with a failed test. */
export type ReplayTestAttemptError = ReplaySuiteTestFailed['error'];

export type ReplayTestAttemptPassed = {
  status: 'passed';
  replayed: number;
  healed: number;
  warnings: readonly string[];
  artifactPaths: readonly string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
};

export type ReplayTestAttemptFailed = {
  status: 'failed';
  error: ReplayTestAttemptError;
  artifactPaths: readonly string[];
  /** Warnings accumulated before the failing step (skipped `optional` steps, capture degradations). */
  warnings: readonly string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  /**
   * The host's verdict that this failure is environmental (device/runner/boot) rather than a
   * test failure, so retrying and continuing the suite cannot help. Classification needs
   * platform boot-diagnostic vocabulary, which the scheduler must not import, so the host
   * tags the outcome and the scheduler only reads the tag.
   */
  infrastructure: boolean;
  /** A typed policy failure that must not repeat this attempt, distinct from infrastructure. */
  stopRetries?: true;
};

/** Every expected attempt state resolves as a tagged outcome; nothing throws across the seam. */
export type ReplayTestAttemptOutcome = ReplayTestAttemptPassed | ReplayTestAttemptFailed;

export type ReplayTestRunReplayParams = {
  filePath: string;
  sessionName: string;
  platform?: ReplayTestPlatform;
  target?: ReplayTestTarget;
  requestId?: string;
  artifactsDir?: string;
  artifactPaths?: Set<string>;
  /** Suggest a single file name for the attempt copy of an artifact the run already collected. */
  onArtifactName?: (sourcePath: string, fileName: string) => void;
  tracePath?: string;
  /**
   * Appends one event to this attempt's timing trace. The host records video lifecycle events
   * into the same trace the scheduler writes; handing it this closure keeps the trace format
   * private to the package instead of exporting a writer from the façade, and scopes the
   * authority to exactly this attempt's trace.
   */
  appendTimingEvent: (event: Record<string, unknown>) => void;
  shard?: ReplayTestShardContext;
  onStep?: ReplayTestAttemptStepSink;
};

export type ReplayTestRunReplay = (
  params: ReplayTestRunReplayParams,
) => Promise<ReplayTestAttemptOutcome>;

export type ReplayTestCleanupSession = (
  sessionName: string,
  artifactPaths?: Set<string>,
) => Promise<readonly string[] | void>;

/**
 * Runs after the attempt settles and before cleanup. Returns a failure outcome when
 * finalization itself failed, or `undefined` when there was nothing to finalize.
 */
export type ReplayTestFinalizeAttempt = (params: {
  sessionName: string;
  artifactPaths: Set<string>;
  artifactsDir?: string;
  tracePath?: string;
  /** Same per-attempt trace appender the run receives; finalization records video events too. */
  appendTimingEvent: (event: Record<string, unknown>) => void;
}) => Promise<ReplayTestAttemptFailed | undefined>;

/** Publish a suite or test event to the reporter for this request. */
export type ReplayTestEmitProgress = (
  event: ReplayTestSuiteProgressEvent | ReplayTestProgressEvent,
) => void;

/** Whether the caller canceled this suite. */
export type ReplayTestIsCanceled = () => boolean;

/** One diagnostic from the suite scheduler. */
export type ReplayTestEmitDiagnostic = (event: {
  level?: 'info' | 'warn' | 'error' | 'debug';
  phase: string;
  durationMs?: number;
  data?: Record<string, unknown>;
}) => void;

/**
 * Bind one attempt to the parent request and the scheduler's absolute deadline. The host registers
 * the abort, relays cancellation, and removes the registration.
 */
export type ReplayTestAttemptCancellation = {
  /** Signal the running attempt to stop. The scheduler calls this on timeout. */
  cancel: () => void;
  /** Release whatever the host bound for this attempt. Always called once it settles. */
  release: () => void;
};

export type ReplayTestBindAttemptCancellation = (params: {
  attemptId: string;
  parentAttemptId?: string;
  /** Absolute time at which the scheduler will cancel this attempt, when bounded. */
  deadlineAtMs?: number;
}) => ReplayTestAttemptCancellation;

export type ReplayTestRuntimeDependencies = {
  runReplay: ReplayTestRunReplay;
  cleanupSession: ReplayTestCleanupSession;
  finalizeAttempt?: ReplayTestFinalizeAttempt;
  emitProgress: ReplayTestEmitProgress;
  isCanceled: ReplayTestIsCanceled;
  emitDiagnostic: ReplayTestEmitDiagnostic;
  bindAttemptCancellation: ReplayTestBindAttemptCancellation;
  discoverSources: ReplayTestDiscoverSources;
  resolveShardTargets: ReplayTestResolveShardTargets;
};

/**
 * What attempt execution needs. Discovery and shard resolution happen once, in the suite entry
 * point, so nothing below it is handed the ability to enumerate sources or bind devices.
 */
export type ReplayTestExecutionDependencies = Omit<
  ReplayTestRuntimeDependencies,
  'discoverSources' | 'resolveShardTargets'
>;

export type ReplayTestShardMode = 'all' | 'split';

/**
 * The device a shard runs against, in neutral vocabulary.
 *
 * The scheduler reads `id`/`name` for session labels and progress metadata. `platform` and
 * `target` are here because the host needs them to bind a nested request, and both are already
 * neutral kernel types — so `DeviceInfo` itself never crosses into scheduling.
 */
export type ReplayTestShardTarget = Readonly<{
  id: string;
  name: string;
  platform: ReplayTestPlatform;
  target?: ReplayTestTarget;
}>;

export type ReplayTestShardContext = {
  shardIndex: number;
  shardCount: number;
  device: ReplayTestShardTarget;
};

/**
 * Select eligible devices for the requested shards. Apply allowlists and simulator set paths, and
 * reject runs with too few devices. The scheduler assigns tests to shards.
 */
export type ReplayTestResolveShardTargets = (
  shardCount: number,
) => Promise<readonly ReplayTestShardTarget[]>;
