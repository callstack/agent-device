/**
 * Shared Linux input-tool resolution — display server and input tool.
 *
 * The display decision comes from the provider that is running the action, never an ambient read
 * (#3794). Nothing is memoized: a refusal simply throws, and the next call asks again, which is what
 * lets a tool installed while the daemon runs answer without a restart.
 */

import { AppError } from '@agent-device/kernel/errors';
import type { LinuxInputSelection, LinuxToolProvider } from './tool-provider-types.ts';

export const YDOTOOL_MIN_MAJOR = 1;
export const YDOTOOL_MIN_VERSION = '1.0';
const PROBE_TIMEOUT_MS = 2_000;
const YDOTOOL_VERSION_RE = /(?:^|[\s(])v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][\w.-]+)?(?=$|[\s),])/;

export type YdotoolVersionCheck =
  | Readonly<{ status: 'supported'; version: string; source: 'ydotoold' | 'ydotool' }>
  | Readonly<{ status: 'unsupported'; version: string; source: 'ydotoold' | 'ydotool' }>
  | Readonly<{ status: 'unreadable' }>;

export function parseYdotoolVersion(
  output: string,
): { version: string; major: number } | undefined {
  const match = YDOTOOL_VERSION_RE.exec(output);
  if (!match) return undefined;
  const major = Number(match[1]);
  if (!Number.isSafeInteger(major)) return undefined;
  const version =
    match[3] === undefined ? `${match[1]}.${match[2]}` : `${match[1]}.${match[2]}.${match[3]}`;
  return { version, major };
}

/**
 * Probe the installed ydotool version. Check the `ydotool` client first so a stale 0.1.x client
 * cannot be masked by a newer `ydotoold`, and fall back to `ydotoold --version` when `ydotool`
 * omits `--version` or fails to report a readable version (as some 1.x builds do).
 */
export async function probeYdotoolVersion(
  provider: LinuxToolProvider,
  signal?: AbortSignal,
): Promise<YdotoolVersionCheck> {
  signal?.throwIfAborted();
  const candidates: ReadonlyArray<'ydotoold' | 'ydotool'> = (await provider.whichCommand(
    'ydotoold',
  ))
    ? ['ydotool', 'ydotoold']
    : ['ydotool'];
  for (const binary of candidates) {
    signal?.throwIfAborted();
    let result: Awaited<ReturnType<LinuxToolProvider['runCommand']>>;
    try {
      result = await provider.runCommand(binary, ['--version'], {
        allowFailure: true,
        timeoutMs: PROBE_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    const parsed = parseYdotoolVersion(`${result.stdout}\n${result.stderr}`);
    if (parsed) {
      return {
        status: parsed.major >= YDOTOOL_MIN_MAJOR ? 'supported' : 'unsupported',
        version: parsed.version,
        source: binary,
      };
    }
  }
  return { status: 'unreadable' };
}

export function unsupportedYdotoolMessage(version: string): string {
  return `ydotool ${version} is too old for Wayland input synthesis; ydotool >= ${YDOTOOL_MIN_VERSION} is required (older versions ignore --absolute and v1 click codes and can exit 0).`;
}

export async function ensureInputTool(provider: LinuxToolProvider): Promise<LinuxInputSelection> {
  const display = provider.display.detectDisplayServer();

  if (display === 'wayland') {
    if (!(await provider.whichCommand('ydotool'))) {
      throw new AppError(
        'TOOL_MISSING',
        `ydotool >= ${YDOTOOL_MIN_VERSION} is required for input synthesis on Wayland (xdotool does not work on Wayland). Install ydotool >= ${YDOTOOL_MIN_VERSION}.`,
      );
    }
    const version = await probeYdotoolVersion(provider);
    if (version.status === 'unsupported') {
      throw new AppError('TOOL_MISSING', unsupportedYdotoolMessage(version.version));
    }
    return { tool: 'ydotool', display };
  }

  if (await provider.whichCommand('xdotool')) return { tool: 'xdotool', display };
  throw new AppError(
    'TOOL_MISSING',
    'xdotool is required for input synthesis on X11. Install it via your package manager.',
  );
}
