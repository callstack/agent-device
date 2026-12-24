import path from 'node:path';
import type { HarmonyServerEndpoint } from '@agent-device/contracts/platform-plugin';
import type {
  PlatformBackgroundProcess,
  PlatformHost,
  PlatformOutputSink,
} from 'agent-device/plugins';
import {
  harmonyConfiguredToolchainRootEnvNames,
  harmonyToolchainDirectories,
} from './toolchain-roots.ts';

/** What the host answered a command: its streams and its exit code. */
export type HarmonyCommandResult = Awaited<ReturnType<PlatformHost['runCommand']>>;

export type HarmonyRunOptions = Readonly<{
  allowFailure?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

/** What a streamed HDC command needs: where its output goes, and where its owner's proof lives. */
export type HarmonyStreamOptions = Readonly<{
  /** Where the host-managed process's output is appended, opened and owned by the core. */
  output: PlatformOutputSink;
  /** The app-log marker path the host publishes while the stream lives and clears when it ends. */
  markerPath?: string;
  allowFailure?: boolean;
  signal?: AbortSignal;
}>;

/** HDC to spawn, and the arguments that name its server ahead of every command. */
export type HarmonyHdcCommand = Readonly<{ executable: string; args: readonly string[] }>;

/**
 * The plugin's route to host commands, bound to the `PlatformHost` the core handed `setup()`. The
 * core owns executable resolution, the spawn environment, and the exec trace, so a `--debug` log
 * shows what this family ran under its request id.
 *
 * Every spawn and every toolchain probe goes through that host rather than this bundle's own copy of
 * the host kit: the daemon's command scope never enters the bundled copy, so a spawn made from it
 * would run with the daemon process environment instead of the host environment captured for the
 * request, and would drop the family's traces. Only host-kit *types* are imported here, which cost
 * the bundle nothing.
 *
 * Each command is launched with the documented HarmonyOS toolchain roots prepended to `PATH`, so this
 * family resolves the same HDC an interactive shell does while the core names no HarmonyOS
 * configuration. A streamed command gets the same preparation, so a toolchain that needs a sibling
 * executable on `PATH` serves `logs start` as well as it serves discovery and interaction.
 */
export type HarmonyCommandRunner = Readonly<{
  /** `executable` is an absolute path from a configured root, or a name the host `PATH` resolves. */
  run(
    executable: string,
    args: readonly string[],
    options?: HarmonyRunOptions,
  ): Promise<HarmonyCommandResult>;
  /**
   * Starts one command the core keeps running after this call returns — the family's `hilog` stream —
   * through the setup host's managed process service, so the stream gets an ownership marker, a stop,
   * and the same toolchain environment as {@link run}.
   */
  start(
    executable: string,
    args: readonly string[],
    options: HarmonyStreamOptions,
  ): Promise<PlatformBackgroundProcess>;
  /**
   * HDC to spawn: an absolute path from a documented toolchain root when one carries it, else the
   * bare `hdc` for the host `PATH` to resolve.
   */
  resolveHdc(): Promise<HarmonyHdcCommand>;
  /** The environment every command here runs with. */
  environment(): Promise<Readonly<Record<string, string>>>;
  /** True when a documented root carries an executable HDC, so no `PATH` lookup is needed. */
  toolchainHdc(): Promise<string | undefined>;
  /**
   * The documented root names this host's environment holds, in resolution order. Empty when the
   * environment the host started with names none of them — which is what a caller who exported a root
   * in a later shell needs to hear, because this runner cannot see that export.
   */
  configuredToolchainRootEnvNames(): readonly string[];
}>;

/**
 * Binds the host the plugin was set up with. Toolchain roots are probed per command, so tooling
 * installed while a daemon runs is picked up without a restart.
 */
export function createHarmonyCommandRunner(
  host: PlatformHost,
  server?: () => HarmonyServerEndpoint,
): HarmonyCommandRunner {
  const env = host.env;
  const isExecutable = (candidate: string) => host.isFileExecutable(candidate);
  const environment = async () => {
    const base = await harmonySpawnEnvironment(env, isExecutable);
    if (!server) return base;
    // HDC locks its server PID file in TMPDIR even when the server port is unique.
    const { port, directory } = server();
    return { ...base, TMPDIR: directory, OHOS_HDC_SERVER_PORT: String(port) };
  };
  return Object.freeze({
    run: async (executable, args, options) =>
      await host.runCommand(executable, [...args], {
        ...options,
        env: await environment(),
      }),
    start: async (executable, args, options) =>
      await host.startBackgroundCommand(
        {
          command: {
            executable,
            args,
            env: await environment(),
            ...(options.allowFailure === undefined ? {} : { allowFailure: options.allowFailure }),
          },
          output: options.output,
          ...(options.markerPath === undefined ? {} : { markerPath: options.markerPath }),
        },
        options.signal,
      ),
    resolveHdc: async () => ({
      executable: (await harmonyToolchainHdc(env, isExecutable)) ?? 'hdc',
      // Client-only mode keeps a command from starting a detached server after a disconnect.
      args: server ? ['-p', '-s', '127.0.0.1:' + server().port] : [],
    }),
    environment,
    toolchainHdc: async () => await harmonyToolchainHdc(env, isExecutable),
    configuredToolchainRootEnvNames: () => harmonyConfiguredToolchainRootEnvNames(env),
  });
}

/**
 * DevEco's command-line tools do not amend `PATH` for non-interactive processes. Honoring the
 * documented roots here means the daemon spawns the HDC an interactive shell resolves, without the
 * core naming HarmonyOS configuration and without this plugin reading the host environment or the
 * filesystem itself (ADR 0019): both come from the host it was set up with.
 */
async function harmonySpawnEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  isExecutable: (candidate: string) => Promise<boolean>,
): Promise<Readonly<Record<string, string>>> {
  const root = await harmonyToolchainRoot(env, isExecutable);
  const currentEntries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const entries = root
    ? [root, ...currentEntries.filter((entry) => entry !== root)]
    : currentEntries;
  const spawnEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) spawnEnv[key] = value;
  }
  spawnEnv.PATH = entries.join(path.delimiter);
  return spawnEnv;
}

/** HDC from the first documented root that carries it, if any. */
async function harmonyToolchainHdc(
  env: Readonly<Record<string, string | undefined>>,
  isExecutable: (candidate: string) => Promise<boolean>,
): Promise<string | undefined> {
  const root = await harmonyToolchainRoot(env, isExecutable);
  return root ? path.join(root, 'hdc') : undefined;
}

/**
 * The first documented root holding an executable HDC, checked in the documented order so
 * `HDC_SDK_PATH` wins over `DEVECO_SDK_HOME`, which wins over the command-line tools home. The order
 * and the directory layout come from `toolchain-roots.ts`, the same list the hint and the doctor's
 * evidence name, so a probe cannot report a root the prose does not.
 */
async function harmonyToolchainRoot(
  env: Readonly<Record<string, string | undefined>>,
  isExecutable: (candidate: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const root of harmonyToolchainDirectories(env)) {
    if (await isExecutable(path.join(root, 'hdc'))) return root;
  }
  return undefined;
}
