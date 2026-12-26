import type { DoctorCheck } from '@agent-device/contracts/observability';
import {
  probeYdotoolCapability,
  unsupportedYdotoolMessage,
  YDOTOOL_MIN_VERSION,
} from './linux-env.ts';
import type { LinuxToolProvider } from './tool-provider-types.ts';
import { linuxToolSlotCommands } from './tool-provider.ts';

const PROBE_TIMEOUT_MS = 2_000;

type PointerAccelerationCheck =
  | Readonly<{ status: 'flat' }>
  | Readonly<{ status: 'adaptive'; device: string; identifier?: string }>
  | Readonly<{ status: 'unchecked' }>;

/**
 * The toolchain row `doctor --platform linux` reports. The plugin answers it over the host command
 * route it was set up with, so the versions it reads are the ones the family would spawn, and nothing
 * is probed through the bundle's own copy of the host kit.
 *
 * Linux has no single toolchain to name — the family needs an input synthesizer, a clipboard tool, a
 * screenshot tool and the AT-SPI helper — so the row reports the tools it found and names the ones a
 * desktop session would be missing.
 */
export async function linuxToolchainCheck(
  provider: LinuxToolProvider,
  signal?: AbortSignal,
): Promise<DoctorCheck> {
  const display = provider.display.detectDisplayServer();
  const found: string[] = [];
  const missing: string[] = [];
  for (const slot of requiredLinuxToolSlots(display)) {
    let present: string | undefined;
    for (const tool of slot) {
      signal?.throwIfAborted();
      if (await provider.whichCommand(tool)) {
        present = tool;
        break;
      }
    }
    if (present) found.push(present);
    else missing.push(slot.join(' or '));
  }
  if (display === 'x11') {
    const evidence = { display, tools: found, missingTools: missing };
    if (missing.length > 0) {
      return {
        id: 'toolchain',
        status: missing.includes(inputToolFor(display)) ? 'fail' : 'warn',
        summary: `Linux desktop tools: missing ${missing.join(', ')}.`,
        hint: linuxInstallHint(display),
        command: `${inputToolFor(display)} --version`,
        evidence,
      };
    }
    return {
      id: 'toolchain',
      status: 'pass',
      summary: `Linux desktop tools: ${display} session with ${found.join(', ')}.`,
      command: `${inputToolFor(display)} --version`,
      evidence,
    };
  }

  signal?.throwIfAborted();
  const ydotoolCapability = found.includes('ydotool')
    ? await probeYdotoolCapability(provider, signal)
    : undefined;
  signal?.throwIfAborted();
  const pointerAcceleration = await probeWaylandPointerAcceleration(provider, signal);
  const evidence = {
    display,
    tools: found,
    missingTools: missing,
    ...(ydotoolCapability === undefined ? {} : { ydotoolCapability }),
    pointerAcceleration: pointerAcceleration.status,
  };
  const notes: string[] = [];
  const hints: string[] = [];
  let status: DoctorCheck['status'] = 'pass';

  if (missing.length > 0) {
    status = missing.includes('ydotool') ? 'fail' : 'warn';
    notes.push(`missing ${missing.join(', ')}`);
    hints.push(linuxInstallHint(display));
  }
  if (ydotoolCapability === 'unsupported') {
    status = 'fail';
    notes.push(unsupportedYdotoolMessage());
    hints.push(`Upgrade ydotool to >= ${YDOTOOL_MIN_VERSION}.`);
  } else if (ydotoolCapability === 'unreadable') {
    if (status === 'pass') status = 'warn';
    notes.push(`ydotool capability probe could not run (>= ${YDOTOOL_MIN_VERSION} required)`);
    hints.push(
      `Ensure ydotool >= ${YDOTOOL_MIN_VERSION} is installed (older 0.1.x builds ignore --absolute and v1 click codes).`,
    );
  }
  if (pointerAcceleration.status === 'adaptive') {
    if (status === 'pass') status = 'warn';
    const swayHint = pointerAcceleration.identifier
      ? `input "${pointerAcceleration.identifier}" accel_profile flat or input type:pointer accel_profile flat`
      : 'input type:pointer accel_profile flat';
    notes.push(
      `pointer acceleration is adaptive on ${pointerAcceleration.device} (ydotool --absolute moves may overshoot)`,
    );
    hints.push(
      `Set accel_profile flat for the ydotoold virtual device (for example in Sway: ${swayHint}).`,
    );
  } else if (pointerAcceleration.status === 'unchecked') {
    notes.push('pointer acceleration was not checked');
  }

  const base =
    missing.length > 0
      ? `Linux desktop tools: ${display} session`
      : `Linux desktop tools: ${display} session with ${found.join(', ')}`;
  const summary = notes.length > 0 ? `${base}; ${notes.join('; ')}.` : `${base}.`;
  return {
    id: 'toolchain',
    status,
    summary,
    ...(hints.length > 0 ? { hint: hints.join(' ') } : {}),
    command: 'ydotool help',
    evidence,
  };
}

async function probeWaylandPointerAcceleration(
  provider: LinuxToolProvider,
  signal?: AbortSignal,
): Promise<PointerAccelerationCheck> {
  signal?.throwIfAborted();
  if (!(await provider.whichCommand('swaymsg'))) return { status: 'unchecked' };
  signal?.throwIfAborted();
  let result: Awaited<ReturnType<LinuxToolProvider['runCommand']>>;
  try {
    result = await provider.runCommand('swaymsg', ['-t', 'get_inputs'], {
      allowFailure: true,
      timeoutMs: PROBE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
  } catch {
    signal?.throwIfAborted();
    return { status: 'unchecked' };
  }
  if (result.exitCode !== 0 || !result.stdout.trim()) return { status: 'unchecked' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { status: 'unchecked' };
  }
  if (!Array.isArray(parsed)) return { status: 'unchecked' };
  const pointers = parsed.filter((entry): entry is Record<string, unknown> => {
    if (typeof entry !== 'object' || entry === null) return false;
    return entry.type === 'pointer' || entry.type === 'touchpad';
  });
  const ydotoold = pointers.filter((entry) =>
    `${String(entry.identifier ?? '')} ${String(entry.name ?? '')}`
      .toLowerCase()
      .includes('ydotool'),
  );
  if (ydotoold.length === 0) return { status: 'unchecked' };
  let sawFlat = false;
  for (const entry of ydotoold) {
    const libinput = entry.libinput;
    if (typeof libinput !== 'object' || libinput === null) continue;
    const profile = (libinput as Record<string, unknown>).accel_profile;
    if (profile === 'adaptive') {
      const identifier =
        typeof entry.identifier === 'string' && entry.identifier.length > 0
          ? entry.identifier
          : undefined;
      return {
        status: 'adaptive',
        device:
          identifier ?? (typeof entry.name === 'string' && entry.name ? entry.name : 'pointer'),
        ...(identifier ? { identifier } : {}),
      };
    }
    if (profile === 'flat') sawFlat = true;
  }
  return sawFlat ? { status: 'flat' } : { status: 'unchecked' };
}

function inputToolFor(display: 'wayland' | 'x11'): string {
  return display === 'wayland' ? 'ydotool' : 'xdotool';
}

/** One entry per slot the family needs; a slot is satisfied by any of its commands. */
function requiredLinuxToolSlots(display: 'wayland' | 'x11'): readonly (readonly string[])[] {
  const { clipboard, screenshot } = linuxToolSlotCommands(display);
  return [[inputToolFor(display)], clipboard, screenshot, ['python3']];
}

function linuxInstallHint(display: 'wayland' | 'x11'): string {
  return display === 'wayland'
    ? `Install ydotool >= ${YDOTOOL_MIN_VERSION}, wl-clipboard, grim and python3-gi, and set pointer acceleration to flat for Wayland pointer commands.`
    : 'Install xdotool, xclip, scrot (or ImageMagick) and python3-gi with your distribution package manager.';
}
