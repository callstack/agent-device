/** The `am start -W` command inside an adb launch, without its device-side wait limit. */
export function withoutAndroidLaunchWait(args: readonly string[]): string[] {
  const [subcommand = '', wait = '', ...command] = args;
  return wait.startsWith('set -o pipefail; timeout ')
    ? [subcommand, ...command.slice(0, -1)]
    : [...args];
}
