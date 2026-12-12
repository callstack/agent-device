import path from 'node:path';

const HARMONY_TOOLCHAIN_ROOT_LAYOUT = {
  HDC_SDK_PATH: (root: string) => root,
  DEVECO_SDK_HOME: (root: string) => path.join(root, 'default', 'openharmony', 'toolchains'),
  HARMONYOS_COMMAND_LINE_TOOLS: (root: string) =>
    path.join(root, 'sdk', 'default', 'openharmony', 'toolchains'),
};

/** Environment variables the daemon reads in order to find HDC outside its startup PATH. */
export const HARMONY_TOOLCHAIN_ROOT_ENV_NAMES = Object.freeze(
  Object.keys(HARMONY_TOOLCHAIN_ROOT_LAYOUT),
);

/** An environment that names — or names no — HarmonyOS toolchain root. */
export type HarmonyToolchainRootEnv = Readonly<Record<string, string | undefined>>;

/**
 * The toolchain directories the given environment names, in resolution order. Surrounding
 * whitespace is removed and blank roots are dropped.
 * `HDC_SDK_PATH` is the directory itself, `DEVECO_SDK_HOME` is the SDK home, and
 * `HARMONYOS_COMMAND_LINE_TOOLS` is the command-line tools home with the SDK below it.
 */
export function harmonyToolchainDirectories(env: HarmonyToolchainRootEnv): readonly string[] {
  return Object.entries(HARMONY_TOOLCHAIN_ROOT_LAYOUT).flatMap(([name, resolveDirectory]) => {
    const root = env[name]?.trim();
    return root ? [resolveDirectory(root)] : [];
  });
}

/** The root names this environment holds, in {@link HARMONY_TOOLCHAIN_ROOT_ENV_NAMES} order. */
export function harmonyConfiguredToolchainRootEnvNames(env: HarmonyToolchainRootEnv): string[] {
  return HARMONY_TOOLCHAIN_ROOT_ENV_NAMES.filter((name) => Boolean(env[name]?.trim()));
}

/** The root names as one readable list, for prose that must name every one of them. */
export function harmonyToolchainRootEnvNames(): string {
  const names = HARMONY_TOOLCHAIN_ROOT_ENV_NAMES;
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
}
