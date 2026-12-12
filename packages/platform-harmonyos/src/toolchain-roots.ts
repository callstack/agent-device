import path from 'node:path';

/**
 * The environment names a host points at its HDC toolchains directory with, in resolution order.
 * DevEco's command-line tools do not amend `PATH` for non-interactive processes, so this family reads
 * the roots itself — over the host it was set up with, which is the environment the daemon started
 * with. That is the rule the `hdc`-missing hint in `toolchain-hint.ts` tells the caller about.
 */
export const HARMONY_TOOLCHAIN_ROOT_ENV_NAMES = Object.freeze([
  'HDC_SDK_PATH',
  'DEVECO_SDK_HOME',
  'HARMONYOS_COMMAND_LINE_TOOLS',
] as const);

/** An environment that names — or names no — HarmonyOS toolchain root. */
export type HarmonyToolchainRootEnv = Readonly<Record<string, string | undefined>>;

/**
 * The toolchain directories the given environment names, in resolution order. Surrounding
 * whitespace is removed and blank roots are dropped.
 * `HDC_SDK_PATH` is the directory itself, `DEVECO_SDK_HOME` is the SDK home, and
 * `HARMONYOS_COMMAND_LINE_TOOLS` is the command-line tools home with the SDK below it.
 */
export function harmonyToolchainDirectories(env: HarmonyToolchainRootEnv): readonly string[] {
  const devecoSdkHome = env.DEVECO_SDK_HOME?.trim();
  const commandLineToolsHome = env.HARMONYOS_COMMAND_LINE_TOOLS?.trim();
  const directories = [
    env.HDC_SDK_PATH?.trim(),
    devecoSdkHome ? path.join(devecoSdkHome, 'default', 'openharmony', 'toolchains') : undefined,
    commandLineToolsHome
      ? path.join(commandLineToolsHome, 'sdk', 'default', 'openharmony', 'toolchains')
      : undefined,
  ];
  return directories.filter((directory): directory is string => Boolean(directory));
}

/** The root names this environment holds, in {@link HARMONY_TOOLCHAIN_ROOT_ENV_NAMES} order. */
export function harmonyConfiguredToolchainRootEnvNames(env: HarmonyToolchainRootEnv): string[] {
  return HARMONY_TOOLCHAIN_ROOT_ENV_NAMES.filter((name) => Boolean(env[name]?.trim()));
}

/** The root names as one readable list, for prose that must name every one of them. */
export function harmonyToolchainRootEnvNames(): string {
  const names: readonly string[] = HARMONY_TOOLCHAIN_ROOT_ENV_NAMES;
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;
}
