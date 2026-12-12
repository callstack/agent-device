import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { harmonyToolchainRootEnvNames } from './toolchain-roots.ts';

/**
 * The prose every `hdc`-missing answer of this family states, from the one place: discovery, app logs,
 * interaction and the doctor's toolchain row.
 *
 * It states the rule a caller cannot infer from the failure: the daemon resolves `PATH` and the
 * documented roots once, from the environment it started with, so exporting a root in a later shell
 * reaches only a daemon started after that export. It then names the stop that makes the new daemon
 * start, pinned to the state directory of the daemon that answered, and says the stop runs on the host
 * that runs that daemon — a remote caller cannot retire a daemon from its own shell.
 *
 * `daemonStateDir` is the setup host's: the state directory the answering daemon was started with, so
 * the printed stop retires that daemon rather than one the caller has to look up.
 */
export function harmonyHdcMissingHint(daemonStateDir: string): string {
  const stop = `agent-device daemon stop --state-dir ${shellQuoteIfNeeded(daemonStateDir)}`;
  return (
    `Install HarmonyOS Command Line Tools, then add its sdk/default/openharmony/toolchains ` +
    `directory to PATH, or set ${harmonyToolchainRootEnvNames()}. The running daemon resolves PATH ` +
    `and these roots from the environment it started with, so exporting them afterwards does not ` +
    `reach that daemon. Stop it with \`${stop}\` on the host that runs it, then rerun the command ` +
    `so a new daemon starts with the environment you exported.`
  );
}
