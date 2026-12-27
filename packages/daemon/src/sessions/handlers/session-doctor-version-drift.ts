import path from 'node:path';
import { isExecutablePath, runCmd } from '@agent-device/host-kit/command';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { DoctorCheck } from '@agent-device/contracts/observability';

const INSTALLED_BINARY = 'agent-device';
const VERSION_PROBE_TIMEOUT_MS = 5_000;
const CHECK_ID = 'agent-device';

/** The first `agent-device` on PATH, with the version it reports (`null` when unreadable). */
export type PathInstall = Readonly<{ path: string; version: string | null }>;

/**
 * The first `agent-device` on PATH — the binary a bare command runs. Later PATH
 * hits are shadowed by it, so doctor never spawns them: one probe is enough to
 * expose the mixed-entry trap, and the hint stays about the entry point the
 * user actually reaches.
 */
export async function probeFirstPathInstall(
  env: EnvMap,
  signal?: AbortSignal,
): Promise<PathInstall | null> {
  const pathValue = env['PATH'] ?? env['Path'];
  if (!pathValue) return null;
  for (const directory of pathValue.split(path.delimiter)) {
    signal?.throwIfAborted();
    const trimmedDirectory = directory.trim();
    if (!trimmedDirectory) continue;
    const binaryPath = path.join(trimmedDirectory, INSTALLED_BINARY);
    if (!(await isExecutablePath(binaryPath))) continue;
    return { path: binaryPath, version: await probeVersion(binaryPath, env, signal) };
  }
  return null;
}

/**
 * The existing `agent-device` doctor check, widened by one PATH probe. The
 * daemon's own build is authoritative; a first PATH install that reports a
 * different version is the stale global (or the fresher repo build) a mixed
 * workflow silently routes work to, and the check warns with the one-entry-point
 * hint. A missing or unreadable PATH install leaves the check as it was.
 */
export function agentDeviceCheck(
  daemonVersion: string,
  stateDir: string,
  pathInstall: PathInstall | null,
): DoctorCheck {
  const evidence = {
    version: daemonVersion,
    stateDir,
    ...(pathInstall === null
      ? {}
      : { pathInstall: { path: pathInstall.path, version: pathInstall.version } }),
  };
  const summary = `agent-device ${daemonVersion} using ${stateDir}`;
  if (
    pathInstall !== null &&
    pathInstall.version !== null &&
    pathInstall.version !== daemonVersion
  ) {
    return {
      id: CHECK_ID,
      status: 'warn',
      summary: `${summary}; PATH's agent-device is ${pathInstall.version}.`,
      hint: 'Run one agent-device build per project. Keep daily work on the global CLI; use the repo build only inside this checkout.',
      evidence,
    };
  }
  return { id: CHECK_ID, status: 'pass', summary, evidence };
}

async function probeVersion(
  binaryPath: string,
  env: EnvMap,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const result = await runCmd(binaryPath, ['--version'], {
      signal,
      env: { ...env },
      timeoutMs: VERSION_PROBE_TIMEOUT_MS,
      allowFailure: true,
    });
    const version = result.stdout.trim().split('\n')[0]?.trim();
    return version ? version : null;
  } catch {
    return null;
  }
}
