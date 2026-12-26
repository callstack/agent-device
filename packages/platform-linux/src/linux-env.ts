/**
 * Shared Linux input-tool resolution — display server and input tool.
 *
 * The display decision comes from the provider that is running the action, never an ambient read
 * (#3794). Nothing is memoized: a refusal simply throws, and the next call asks again, which is what
 * lets a tool installed while the daemon runs answer without a restart.
 */

import { AppError } from '@agent-device/kernel/errors';
import type { LinuxInputSelection, LinuxToolProvider } from './tool-provider-types.ts';

export const YDOTOOL_MIN_VERSION = '1.0';
const PROBE_TIMEOUT_MS = 2_000;

export type YdotoolCapability = 'supported' | 'unsupported' | 'unreadable';

/**
 * Check whether the `ydotool` client is 1.x or newer without contacting the daemon or executing
 * `ydotoold`. `ydotool help` exits 0 on 1.x, and exits 1 (or dies with a signal on 0.2.0) on
 * pre-1.0 releases. Never invoke `ydotoold` for probing: releases before 1.0.3 unlink
 * `/tmp/.ydotool_socket` and start serving even when passed `--version`.
 */
export async function probeYdotoolCapability(
  provider: LinuxToolProvider,
  signal?: AbortSignal,
): Promise<YdotoolCapability> {
  signal?.throwIfAborted();
  let result: Awaited<ReturnType<LinuxToolProvider['runCommand']>>;
  try {
    result = await provider.runCommand('ydotool', ['help'], {
      allowFailure: true,
      timeoutMs: PROBE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch {
    signal?.throwIfAborted();
    return 'unreadable';
  }
  return result.exitCode === 0 ? 'supported' : 'unsupported';
}

export function unsupportedYdotoolMessage(): string {
  return `ydotool is too old for Wayland input synthesis; ydotool >= ${YDOTOOL_MIN_VERSION} is required (older versions ignore --absolute and v1 click codes and can exit 0).`;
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
    const capability = await probeYdotoolCapability(provider);
    if (capability === 'unsupported') {
      throw new AppError('TOOL_MISSING', unsupportedYdotoolMessage());
    }
    return { tool: 'ydotool', display };
  }

  if (await provider.whichCommand('xdotool')) return { tool: 'xdotool', display };
  throw new AppError(
    'TOOL_MISSING',
    'xdotool is required for input synthesis on X11. Install it via your package manager.',
  );
}
