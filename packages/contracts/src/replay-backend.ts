import type { HostCommandRequest, HostCommandResult } from './platform-runtime-host.ts';
import type { DiagnosticEventInput } from './host-diagnostics.ts';
import type { SnapshotClickabilityEvidence } from './snapshot-private-evidence.ts';
import type { DaemonError } from '@agent-device/kernel/errors';
import type { DaemonResponse, SessionRuntimeHints } from '@agent-device/kernel/contracts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { CommandFlags } from './command-flags.ts';
import type { DaemonWireRequest } from './daemon-wire-request.ts';
import type {
  ReplayDivergenceResume,
  ReplayDivergenceSuggestionBasis,
} from './replay-divergence.ts';
import type {
  ReplayDispatchOptions,
  ReplayObservationAuthorityBinder,
  ReplayScriptSourceBundle,
} from './replay.ts';
import type { ScreenRecordingLiveHandle } from './screen-recording-runtime.ts';
import type { RuntimeOperationUnavailability } from './platform-runtime.ts';
import type { SessionAction } from './session-action.ts';
import type {
  SnapshotDiagnosticsState,
  SnapshotDiagnosticsSummary,
} from './snapshot-diagnostics.ts';

/**
 * The slice of the daemon's live session record replay reads. The daemon passes its full
 * `SessionState`; replay never names the record itself, so the port depends on these fields and
 * nothing else the daemon keeps on a session.
 */
export type ReplaySessionState = Readonly<{
  name: string;
  device: DeviceInfo;
  appBundleId?: string;
  actions: SessionAction[];
  trace?: Readonly<{ outPath?: string }>;
  /** An active recording means replay video must not start another; its backend sets the padding. */
  screenRecording?: Readonly<{ handle: Pick<ScreenRecordingLiveHandle, 'inspect'> }>;
  snapshotDiagnostics?: Pick<SnapshotDiagnosticsState, 'samples'>;
}>;

export type ReplaySessionStore = Readonly<{
  get: () => ReplaySessionState | undefined;
  lookup: () => Readonly<{ address: string; session: ReplaySessionState }> | undefined;
  getRuntimeHints: () => SessionRuntimeHints | undefined;
  ensureSessionDir: () => string;
  /** Rejects the request when its device/platform selectors contradict the session's binding. */
  assertSelectorMatches: (flags: DaemonWireRequest['flags']) => void;
  /**
   * The runtime hints an `open` dispatched from this session would run with: the request's own,
   * the session's persisted ones, and the platform defaults the daemon owns.
   */
  resolveOpenRuntimeHints: (params: {
    request: DaemonWireRequest;
    device?: DeviceInfo;
    platform?: 'ios' | 'android';
  }) => SessionRuntimeHints | undefined;
}>;

/**
 * The replay side of the ref-publication owner: the operational capture it reads, a binder for
 * the daemon-side authority that records a capture and publishes exactly its own projection, and
 * the daemon's snapshot capture over this session. The session-store pair the authority is drawn
 * from stays in the daemon.
 */
export type ReplaySessionObservation = Readonly<{
  get: () => ReplaySessionState | undefined;
  bindAuthority: (signal?: AbortSignal) => ReturnType<ReplayObservationAuthorityBinder> &
    Readonly<{
      capture: (params: {
        flags: DaemonWireRequest['flags'];
        includeRects?: boolean;
        logPath: string;
      }) => Promise<{ snapshot: SnapshotState }>;
    }>;
}>;

export type ReplayDispatchRequest = DaemonWireRequest &
  Readonly<{ dispatch?: ReplayDispatchOptions }>;

export type ReplayInvoke = (request: ReplayDispatchRequest) => Promise<DaemonResponse>;

/**
 * The dispatch options a backend may ask the daemon to honor on a nested public command. A key
 * a backend adds without a counterpart in `ReplayDispatchOptions` fails to compile here.
 */
export type ReplayBackendDispatchOptions = Pick<
  ReplayDispatchOptions,
  | 'closeAppOnly'
  | 'killApp'
  | 'observationOnly'
  | 'gestureViewport'
  | 'gestureExecutionProfile'
  | 'settingsAppBundleId'
>;

/** One execution step a backend reports while an attempt runs. */
export type ReplayBackendStep = Readonly<{
  index: number;
  total: number;
  command?: string;
  value?: string;
}>;

export type ReplayBackendSession = Readonly<{
  /** The effective SessionStore key selected by request binding. */
  name: string;
  logPath: string;
  store: ReplaySessionStore;
  /** Bound observation reads and writes used by the ref-publication owner and divergence capture. */
  observationStore: ReplaySessionObservation;
}>;

/** One replay run as a backend sees it: the prepared request, its session, and the dispatch port. */
export type ReplayBackendCommand = Readonly<{
  request: DaemonWireRequest;
  /** The daemon's host facts (env and working directory); a backend never reads the process itself. */
  host: HostEnvironment;
  /**
   * True when the request reached the daemon over its public HTTP surface only: flow scripts are
   * then untrusted and `runScript` HTTP calls may not reach private addresses. Absent means a
   * local caller, which trusts its own scripts.
   */
  publicNetworkOnly?: true;
  /** Dispatch options every request this command issues carries, before its own. */
  dispatch?: ReplayDispatchOptions;
  session: ReplayBackendSession;
  invoke: ReplayInvoke;
  /**
   * The read-only launch-argument capability of a device's owner, when the host composes one: the
   * unavailability a launch with arguments would meet, or `undefined` when nothing refuses them.
   * The input names the launch the backend is about to dispatch — its target and the flags that
   * launch carries — so the host resolves the same device the launch would reach, with or without
   * a prior session. A backend reads it before any mutating dispatch, so a refusal lands with
   * zero mutations; it is never part of the public wire.
   */
  readLaunchArgumentRefusal?: (
    launch: Readonly<{ target: string | undefined; flags: CommandFlags | undefined }>,
  ) => Promise<RuntimeOperationUnavailability | undefined>;
  tracePath?: string;
  appendTraceEvent?: ReplayBackendHost['appendTraceEvent'];
  onStep?: (step: ReplayBackendStep) => void;
}>;

/** What a backend reports about one source before any run: the shared scheduling vocabulary. */
export type ReplaySourceInspection = Readonly<{
  /** The flow's authored title, when the format carries one. */
  title: string | undefined;
  /** A static app target the entry resolves to, for advisory device binding. */
  appTarget: string | undefined;
  /**
   * False when no step a run of the source can take reaches a device; request binding then locks
   * none. Without a request, steps that depend on its platform or bundled includes count.
   */
  needsDevice: boolean;
}>;

/** What request binding knows of a replay before it runs, for a request-aware inspection. */
export type ReplaySourceInspectionRequest = Readonly<{
  /** The platform the request selects, when it names one. */
  platform: CommandFlags['platform'];
  /** Reads a flow file the request carries, by resolved path. */
  readSource: ReplayOptionalSourceReader;
}>;

/** Read a flow file or report that it is unavailable. */
export type ReplayOptionalSourceReader = (resolvedPath: string) => string | undefined;

export type ReplayBackendExportWarning = Readonly<{
  line: number;
  action: string;
  message: string;
}>;

export type ReplayBackendExportResult = Readonly<{
  yaml: string;
  warnings: ReplayBackendExportWarning[];
}>;

/**
 * `TId` is the format grammar's backend vocabulary (`ReplayBackendId` in `@agent-device/ad-script`,
 * which sits above this package), so the registry's keys and the `--maestro` flag's accepted
 * values cannot drift apart.
 */
export type ReplayBackend<TId extends string = string> = Readonly<{
  id: TId;
  /** Collect the entry flow and its included files as a path-to-text map, best effort. */
  collectSourceFiles(params: {
    entryPath: string;
    entrySource: string;
    env?: Readonly<Record<string, string>>;
    readSource: ReplayOptionalSourceReader;
  }): Record<string, string>;
  /** Reads title/app-target metadata from one source, without running it. Throws on an invalid flow. */
  inspectSource(
    source: string,
    sourcePath: string,
    request?: ReplaySourceInspectionRequest,
  ): ReplaySourceInspection;
  /** Runs one replay through the backend's engine, owning no session or wire state. */
  runReplay(command: ReplayBackendCommand): Promise<DaemonResponse>;
  /** Converts a native `.ad` action list into the backend's own script format. */
  exportReplayScript(
    actions: SessionAction[],
    options: { actionLines?: number[]; metadata?: { env?: Record<string, string> } },
  ): ReplayBackendExportResult;
}>;

/** One failed step of a backend run, in the vocabulary the divergence report publishes. */
export type ReplayBackendActionFailure = Readonly<{
  error: DaemonError;
  req: DaemonWireRequest;
  sessionStore: ReplaySessionStore;
  observationStore: ReplaySessionObservation;
  logPath: string;
  replayPath: string;
  stepIndex: number;
  source: Readonly<{ path?: string; line: number }>;
  /** The authored step name, shown in the report and recorded as the failed action. */
  action: string;
  /** The step's display label: its name plus its rendered argument. */
  actionLabel: string;
  /** The `.ad`-shaped action the post-failure capture and suggestion ranking read. */
  captureAction: Readonly<{
    command: string;
    positionals: readonly string[];
    flags: SessionAction['flags'];
  }>;
  /** Control-flow steps fail without suggestions; the post-failure screen is still captured. */
  isControl: boolean;
  /** Values scrubbed from every published string. */
  redactions: readonly Readonly<{ name: string; value: string }>[];
  resume: ReplayDivergenceResume;
  artifactPaths: readonly string[];
  warnings: readonly string[];
  snapshotDiagnostics?: SnapshotDiagnosticsSummary;
  /** Candidate nodes the engine proposes for the failed step, before host ranking and bounding. */
  suggestNodes(
    snapshot: Readonly<{ createdAt: number; nodes: SnapshotNode[] }>,
  ): readonly Readonly<{ node: SnapshotNode; basis: ReplayDivergenceSuggestionBasis }>[];
}>;

/** The device-binding facts a backend resolves a target device from. */
export type ReplayBackendDeviceBinding = Readonly<{
  /** The flow's static app target, when it declares one. */
  appTarget: string | undefined;
  platform: CommandFlags['platform'] | undefined;
}>;

/**
 * The host services a backend plugin reaches. Everything holding process state or daemon
 * session policy is a member; stateless workspace packages stay direct imports of the plugin.
 */
export type ReplayBackendHost = Readonly<{
  emitDiagnostic(event: DiagnosticEventInput): void;
  /** Reads capture-local facts from the host's private evidence owner, without wire fields. */
  readSnapshotClickabilityEvidence(owner: object): SnapshotClickabilityEvidence | undefined;
  /** Refuses capture-derived input when the host has no established screen origin. */
  assertSnapshotScreenOrigin(owner: object, label: string): Promise<void>;
  /** Executes a backend child with the host's subprocess lifecycle and diagnostic scope. */
  runCommand(
    request: Omit<HostCommandRequest, 'env' | 'cwd'> &
      Readonly<{ host: HostEnvironment; stdin?: string; detached?: boolean }>,
    signal?: AbortSignal,
  ): Promise<HostCommandResult>;
  registerSensitiveValue(value: string): void;
  /** Appends one record to the run's trace file, if any; failures are diagnostics, never thrown. */
  appendTraceEvent(tracePath: string | undefined, event: Record<string, unknown>): void;
  /** The `AD_*` variables every replay run is seeded with. */
  buildBuiltinVars(params: {
    req: DaemonWireRequest;
    sessionName: string;
    resolvedPath: string;
    /** The command's host working directory, which relative flow paths resolve against. */
    hostCwd: string;
  }): Record<string, string>;
  /** Reads one file out of the request's script source bundle; throws when it was not sent. */
  readScriptSourceFile(bundle: ReplayScriptSourceBundle, resolvedPath: string): string;
  scriptSourceRequiredMessage: string;
  /**
   * Select a device when neither a session nor an explicit platform specifies one. Only on iOS
   * does the Maestro app target guide selection.
   */
  resolveTargetDevice(
    flags: CommandFlags,
    binding: ReplayBackendDeviceBinding,
    env: EnvMap,
  ): Promise<DeviceInfo>;
  /** The abort signal of the in-flight daemon request. */
  requestSignal(requestId: string | undefined): AbortSignal | undefined;
  /** Builds the REPLAY_DIVERGENCE failure response: screen capture, ranking, bounding, resume. */
  buildActionFailureResponse(failure: ReplayBackendActionFailure): Promise<DaemonResponse>;
}>;

/**
 * Engine-free metadata, importable without evaluating the engine, so help stays light.
 */
export type ReplayBackendDeclaration<TId extends string = string> = Readonly<{
  id: TId;
  package: string;
  installationHint: string;
  help: Readonly<{ summary: string; body: string }>;
}>;

export type ReplayBackendPlugin<TId extends string = string> = Readonly<{
  create(host: ReplayBackendHost): ReplayBackend<TId> | Promise<ReplayBackend<TId>>;
}>;

export type ReplayBackendResolver = (
  id: string,
  host: ReplayBackendHost,
  packageName?: string,
) => Promise<ReplayBackend>;
