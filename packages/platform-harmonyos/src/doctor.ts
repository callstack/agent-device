import path from 'node:path';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HarmonyCommandRunner } from './command-host.ts';
import { harmonyHdcMissingHint } from './toolchain-hint.ts';

const HARMONY_TOOLCHAIN_PROBE_TIMEOUT_MS = 3_000;

/** Where a probe's HDC came from: a configured root, or the host `PATH`. */
type HarmonyHdcSource = 'toolchain-root' | 'PATH';

/**
 * The toolchain row `doctor --platform harmonyos` reports. The probe runs over the plugin's own command
 * route, so the version it reads is the HDC that route would spawn, and the roots it names are the
 * roots the daemon started with.
 *
 * Every row says which environment it read: `environmentSource` is `daemon-startup-environment`,
 * `configuredRootEnvNames` holds the root names that environment holds — empty when it holds none —
 * and `resolvedFrom` says which route the probe's HDC came from. A caller who exported a root in this
 * shell therefore sees why `hdcVersion` stays null while their own `hdc` resolves, and the hint names
 * the stop that starts a daemon which sees the export.
 */
export async function harmonyToolchainCheck(
  commands: HarmonyCommandRunner,
  daemonStateDir: string,
): Promise<DoctorCheck> {
  const configuredRootEnvNames = [...commands.configuredToolchainRootEnvNames()];
  const hdc = await commands.resolveHdc();
  // The route resolves an absolute path only from a configured root, so the answer names its source.
  const resolvedFrom: HarmonyHdcSource = path.isAbsolute(hdc) ? 'toolchain-root' : 'PATH';
  const result = await commands
    .run(hdc, ['-v'], { allowFailure: true, timeoutMs: HARMONY_TOOLCHAIN_PROBE_TIMEOUT_MS })
    .catch(() => undefined);
  const versionLine = result?.exitCode === 0 ? firstOutputLine(result.stdout) : undefined;
  if (!versionLine) {
    return {
      id: 'toolchain',
      status: 'info',
      summary: 'HarmonyOS toolchain: hdc not found or version check failed.',
      hint: harmonyHdcMissingHint(daemonStateDir),
      command: 'hdc -v',
      evidence: {
        hdcVersion: null,
        environmentSource: 'daemon-startup-environment',
        configuredRootEnvNames,
        resolvedFrom,
      },
    };
  }
  return {
    id: 'toolchain',
    status: 'pass',
    summary: `HarmonyOS toolchain: ${versionLine}.`,
    evidence: {
      hdcVersion: versionLine,
      environmentSource: 'daemon-startup-environment',
      configuredRootEnvNames,
      resolvedFrom,
    },
  };
}

/** The first non-empty line of a probe's output, the shape every toolchain version prints. */
function firstOutputLine(output: string): string | undefined {
  return output
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
}
