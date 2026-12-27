import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HarmonyCommandRunner } from './command-host.ts';
import { HARMONY_HDC_MISSING_HINT } from './toolchain-hint.ts';

const HARMONY_TOOLCHAIN_PROBE_TIMEOUT_MS = 3_000;

/**
 * Probe the HDC executable the plugin would launch from the daemon's startup environment.
 * A configured toolchain root can supply that executable even when it is outside PATH.
 */
export async function harmonyToolchainCheck(
  commands: HarmonyCommandRunner,
  signal?: AbortSignal,
): Promise<DoctorCheck> {
  const configuredRootEnvNames = [...commands.configuredToolchainRootEnvNames()];
  const { executable } = await commands.resolveHdc();
  signal?.throwIfAborted();
  const result = await commands
    .run(executable, ['-v'], {
      signal,
      allowFailure: true,
      timeoutMs: HARMONY_TOOLCHAIN_PROBE_TIMEOUT_MS,
    })
    .catch(() => undefined);
  signal?.throwIfAborted();
  const versionLine = result?.exitCode === 0 ? firstOutputLine(result.stdout) : undefined;
  if (!versionLine) {
    return {
      id: 'toolchain',
      status: 'info',
      summary: 'HarmonyOS toolchain: hdc not found or version check failed.',
      hint: HARMONY_HDC_MISSING_HINT,
      command: 'hdc -v',
      evidence: {
        hdcVersion: null,
        environmentSource: 'daemon-startup-environment',
        configuredRootEnvNames,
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
