import type { InventoryPlatformModule } from '@agent-device/contracts/platform-module';
import type { Platform } from '@agent-device/kernel/device';
import type {
  HarmonyPlatformOperations,
  HarmonyPlatformRegistration,
  LinuxPlatformOperations,
  LinuxPlatformRegistration,
  PlatformPlugin,
  VegaPlatformOperations,
  VegaPlatformRegistration,
  WebPlatformOperations,
  WebPlatformRegistration,
} from '@agent-device/contracts/platform-plugin';
import type { PlatformRuntimeModule } from '@agent-device/contracts/platform-runtime-operations';
import type { MacOsPlatformLeafRegistration } from '@agent-device/contracts/macos-platform-leaf';
import type {
  DetachedCommandLaunch,
  HostOperatingSystem,
  OwnedProcessRecord,
  RecordedProcessLiveness,
} from '@agent-device/contracts/platform-runtime-host';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import type { WebProvider } from '@agent-device/contracts/web-provider';
import type { DiagnosticEventInput, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import type {
  HostProcessIdentityFacts,
  HostProcessInfo,
  OwnedProcessReapSummary,
  OwnedProcessRecordStore,
} from '@agent-device/host-kit/process';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * One command the host keeps running after the call returns: a device log tail a plugin streams
 * rather than a command it waits an answer from. `env` is the environment the caller prepared, so a
 * family that resolves its toolchain from roots the core does not name spawns with the same `PATH`
 * its one-shot commands use. The host owns the process table entry, the stop, and the marker.
 */
export type PlatformBackgroundCommand = Readonly<{
  executable: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  allowFailure?: boolean;
}>;

/** Where the host appends a background command's output. */
export type PlatformOutputSink = AsyncDisposable &
  Readonly<{
    write(chunk: string | Uint8Array): Promise<void>;
  }>;

/**
 * A background command the host started. `marker` is the published proof of ownership when the
 * request named a `markerPath`; `terminate` stops the process the host started and settles `wait`.
 */
export type PlatformBackgroundProcess = AsyncDisposable &
  Readonly<{
    marker?: Readonly<{ pid: number; startTime: string; command: string }>;
    wait: Promise<{ stdout: string; stderr: string; exitCode: number | null; signal?: string }>;
    terminate(): Promise<void>;
  }>;

/**
 * A long-lived process a plugin talks to over its stdin and stdout, such as a device shell kept open across
 * requests. Its stderr is discarded. `exited` settles once the process has ended for any reason and its stdout is
 * drained.
 */
export type PlatformInteractiveProcess = Readonly<{
  write(input: string): void;
  onStdout(listener: (chunk: string) => void): void;
  exited: Promise<void>;
  terminate(): void;
}>;

/**
 * How a detached process ended, and what that launch answered: both are declared once in
 * `@agent-device/contracts/platform-runtime-host`, which the host's own exec module and the Linux
 * family read from too, so the surfaces that answer that one question cannot drift. The published
 * plugin declarations inline them, so a plugin author reads the shape without Node's type packages.
 */

/** Authority shared by web setup and daemon-owned web sessions. */
export type PlatformHost = HostEnvironment &
  Readonly<{
    stateDir: string;
    openWebSessionNames?(): readonly string[];
    ownedProcessRecords?: OwnedProcessRecordStore;
    runCommand(
      executable: string,
      args: string[],
      options: {
        env?: HostEnvironment['env'];
        allowFailure?: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
        detached?: boolean;
        stdin?: string;
      },
    ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
    /**
     * True when `path` is a file the host can execute. A plugin that resolves a tool from a
     * directory it was configured with asks the host rather than reading the filesystem itself, so
     * the probe uses the same host authority as the spawn it authorizes.
     */
    isFileExecutable(path: string): Promise<boolean>;
    /**
     * True when the host has a file at `path`, whatever its permissions. A plugin that ships a
     * resource beside its own code asks the host whether the installed package carries it rather than
     * reading the filesystem itself, so the probe is answered by the same authority as the spawn that
     * resource is about to feed. A shipped helper is not executable: its absence names a broken
     * install, not a missing tool, so this is the probe for it and {@link isFileExecutable} is not.
     */
    isFilePresent(path: string): Promise<boolean>;
    /**
     * Whether the host resolves `executable` on its `PATH`, answered against the host environment
     * the plugin was set up with. A plugin that prefers a tool from `PATH` asks this rather than
     * searching `PATH` itself, so the lookup and the spawn it authorizes read one environment.
     */
    isExecutableOnPath(executable: string): Promise<boolean>;
    /**
     * What the host answers about processes the plugin already has pids for.
     *
     * A plugin is bundled with its own copy of the host kit, and the request's command-host and
     * diagnostic scopes never enter that copy, so a process tool run from there answers with the
     * daemon process environment and traces into the plugin's own store instead of the request's.
     * Every process read a plugin makes therefore goes through this facet. Each read keeps its
     * fail-closed answer: a pid the host did not answer for is unknown evidence, never proof a
     * process is gone.
     */
    processes: PlatformHostProcesses;
    /** The operating system the host runs, narrowed to the three it ships backends for. */
    hostOs: HostOperatingSystem;
    /**
     * The Node running the host: its executable, for a launch that must not depend on a `PATH`
     * lookup, and its version, for a capability read off the major number. The plugin launches
     * commands through this host, so the Node that answers is the Node those commands run under.
     */
    nodeExecutablePath: string;
    nodeVersion: string;
    /** The host's temporary directory, which a per-install runtime home and socket dir derive from. */
    temporaryDirectory: string;
    /**
     * This process's own pid, which a process scan must never match as one of its targets. A plugin
     * reads it here rather than from its bundle's process globals, which name the bundle's process.
     */
    processId: number;
    /**
     * Starts one streamed command as a managed process: the host publishes an ownership marker at
     * `markerPath` while the process lives, clears it when the process ends, and stops the process on
     * `terminate()`. A plugin streams through this rather than spawning a process of its own, so a
     * streamed log is the same kind of durable resource the core recovers and cleans up.
     */
    startBackgroundCommand(
      request: Readonly<{
        command: PlatformBackgroundCommand;
        output: PlatformOutputSink;
        markerPath?: string;
      }>,
      signal?: AbortSignal,
    ): Promise<PlatformBackgroundProcess>;
    /**
     * Starts `executable` as a process the plugin writes to and reads from until it ends or is terminated. A
     * plugin keeps a session-like tool open through this rather than spawning a process of its own, so the
     * host's environment and spawn substrate stay the only ones in use. It rejects when `executable` cannot be
     * started.
     */
    openInteractiveCommand(
      executable: string,
      args: readonly string[],
    ): Promise<PlatformInteractiveProcess>;
    /**
     * Posts `body` to a service listening on the host's loopback interface at `port`, such as a device service a
     * plugin forwarded there, and answers the response's status and body. A plugin reaches such a service through
     * this rather than opening a connection of its own. It rejects when no response came: a refused connection
     * rejects with the error's `code` set to `ECONNREFUSED`, and a request that outlived `timeoutMs` rejects with a
     * `COMMAND_FAILED` error whose details carry `timeoutMs`.
     */
    requestLoopbackHttp(
      request: Readonly<{ port: number; body: string; timeoutMs: number; signal?: AbortSignal }>,
    ): Promise<Readonly<{ status: number; body: string }>>;
    /**
     * Starts `executable` detached, with its output discarded, and answers how it ended. A target
     * that outlives the call that started it — a desktop app, a display-server helper — must not
     * hold the request open for its whole life, so the host starts it, unrefs it, and reports its
     * exit through `exited` instead of awaiting it.
     */
    launchDetached(
      executable: string,
      args: string[],
      options: { env?: HostEnvironment['env'] },
    ): Promise<DetachedCommandLaunch>;
    emitDiagnostic(event: DiagnosticEventInput): void;
    withDiagnosticTimer: typeof withDiagnosticTimer;
  }>;

/**
 * The process facet of {@link PlatformHost}: reads a plugin may make about pids it already knows,
 * and the stop that acts on one. Named apart from the host so a plugin can pass just what a fleet
 * scan needs.
 */
export type PlatformHostProcesses = Readonly<{
  /** The host's process table. A plugin accounts for a fleet it started from this one read. */
  list(options: { timeoutMs: number; signal?: AbortSignal }): Promise<readonly HostProcessInfo[]>;
  /**
   * What the host says about each pid named, as the facts a caller acts on before it signals:
   * start time, command, and whether the pid is a zombie. A pid the host did not answer for maps to
   * all-`null` facts.
   */
  readIdentities(
    pids: Iterable<number>,
    options?: { timeoutMs?: number },
  ): Promise<ReadonlyMap<number, HostProcessIdentityFacts>>;
  /**
   * The executable each pid is running, for a caller that must prove provenance rather than match a
   * command line. A pid the host cannot name is absent, which is unknown evidence, not absence of
   * the process.
   */
  readExecutablePaths(pids: Iterable<number>): Promise<ReadonlyMap<number, string>>;
  /**
   * The descendants of `rootPids` among `processes`, following parentage through to the whole subtree.
   *
   * A fleet scan matches the processes it owns and then has to include what they parented, which is a
   * question about the host's process table rather than about the caller's matchers: only the host
   * knows which parent-child relation its own table records. The rows are the caller's, so no second
   * snapshot is taken and the answer cannot drift from the scan that produced them.
   */
  expandTree(rootPids: readonly number[], processes: readonly HostProcessInfo[]): HostProcessInfo[];
  /**
   * Whether each owned-process record still names the live process it recorded, judging all of them
   * from one process-tool snapshot the host took.
   *
   * The fail-closed reading is the host's rule rather than the caller's. A pid the table did not list
   * is unknown evidence unless the host's own liveness probe refuses it too, because a process tool
   * that answered nothing is not proof a process exited; and only a start time the host can compare
   * with the recorded one, in the host's own format, proves the pid changed hands. A plugin that
   * applied this rule itself would have to know the start-time formats of a machine it does not run
   * commands on, and would read them with a process tool outside the request's exec trace.
   */
  judgeRecordedLiveness(
    records: readonly OwnedProcessRecord[],
  ): Promise<readonly RecordedProcessLiveness[]>;
  /**
   * Stops every process an owned-process record names, and forgets only the ones it watched leave.
   * The store is the host's own, so the record the reaper rewrites is the one the daemon reads. The
   * reaper's own identity reads and signals run under the host, exactly as a stop does.
   */
  reapOwnedRecords(
    store: OwnedProcessRecordStore,
    options?: {
      openWebSessionNames?: readonly string[];
      purposes?: readonly string[];
      termTimeoutMs?: number;
      killTimeoutMs?: number;
    },
  ): Promise<OwnedProcessReapSummary>;
  /**
   * Runs `task` while the host holds the process lock at `lockDirPath`, and answers the lock's own
   * questions — which process owns the claim, and whether that owner is still that process — from the
   * host's copy of the lock mechanics.
   *
   * A lock is not a file write: claiming one names this process's identity with a process-tool read,
   * and every poll of a held or stale lock re-proves the recorded owner and the guard holder with
   * another. Run from the plugin's bundled copy, those reads answer with the daemon process
   * environment and trace into the bundle's own store, so the request that waited shows no wait. The
   * host is the process that takes the claim, so it names its own identity rather than being told it.
   */
  withLock<T>(params: {
    /** The lock directory the host creates, holds and removes. */
    lockDirPath: string;
    /** How long the plugin will wait for a claim it cannot take; the host owns the poll. */
    timeoutMs: number;
    /** Names this lock in a timeout or an unverified release, in the request's log. */
    description?: string;
    /** Ends the wait for a claim the plugin cannot take when the request is cancelled. */
    signal?: AbortSignal;
    task: () => Promise<T>;
  }): Promise<T>;
}>;

export type PlatformSetup<Family extends Platform = Platform> = Family extends Platform
  ? Readonly<{
      family: Family;
      inventoryModule: Readonly<{
        family: Family;
        loadInventory(...args: never[]): Promise<unknown>;
      }>;
      runtimeModule: Readonly<{
        family: Family;
        loadRuntime(...args: never[]): Promise<unknown>;
      }>;
      createInteractor(...args: never[]): Promise<unknown>;
    }> &
      (Family extends 'web'
        ? Readonly<{
            withRequestProvider<T>(provider: WebProvider, task: () => Promise<T>): Promise<T>;
            operations: WebPlatformOperations;
          }>
        : Family extends 'vega'
          ? Readonly<{
              withRequestProvider<T>(
                provider: VegaToolProvider,
                task: () => Promise<T>,
              ): Promise<T>;
              operations: VegaPlatformOperations;
            }>
          : Family extends 'harmonyos'
            ? Readonly<{ operations: HarmonyPlatformOperations }>
            : Family extends 'linux'
              ? Readonly<{ operations: LinuxPlatformOperations }>
              : unknown)
  : never;

export type RegisteredPlatformSetup<Family extends Platform = Platform> = Family extends Platform
  ? Family extends 'web'
    ? WebPlatformRegistration
    : Family extends 'vega'
      ? VegaPlatformRegistration
      : Family extends 'harmonyos'
        ? HarmonyPlatformRegistration
        : Family extends 'linux'
          ? LinuxPlatformRegistration
          : Readonly<{
              family: Family;
              createInteractor: PlatformPlugin['createInteractor'];
              inventoryModule: InventoryPlatformModule<Family>;
              runtimeModule: PlatformRuntimeModule & { readonly family: Family };
            }>
  : never;

export type PlatformContribution =
  | {
      [Family in Platform]: Readonly<{
        kind: 'platform';
        family: Family;
        appleOs?: never;
        /** Registers modules and operations. Setup itself does not start or install the backend. */
        setup(host: PlatformHost): PlatformSetup<Family> | Promise<PlatformSetup<Family>>;
      }>;
    }[Platform]
  | MacOsPlatformLeafContribution;

/**
 * The one leaf contribution: macOS desktop automation under the bundled `apple` family. The Apple
 * owner keeps the family claim and calls what this setup registers at its macOS branches.
 */
export type MacOsPlatformLeafContribution = Readonly<{
  kind: 'platform';
  family: 'apple';
  appleOs: 'macos';
  setup(host: PlatformHost): MacOsPlatformLeafRegistration | Promise<MacOsPlatformLeafRegistration>;
}>;
