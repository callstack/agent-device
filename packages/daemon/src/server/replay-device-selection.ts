import {
  parseReplayInput,
  resolveReplayFormat,
  type ReplayBackendId,
} from '@agent-device/ad-script';
import type { ResolveTargetDeviceOptions } from '@agent-device/device-selection/dispatch-resolve';
import { buildOpenTargetDeviceResolutionOptions } from '@agent-device/device-selection/open-target';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { CommandFlags } from '@agent-device/contracts/command';
import { readReplayScriptSourceFile } from '@agent-device/replay-port/script-source';
import type { ReplayBackend, ReplaySourceInspection } from '@agent-device/contracts/replay-backend';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';
import type { DaemonRequest } from '../core/daemon-request.ts';
import {
  appTargetResolutionOptions,
  buildMaestroReplayTargetDeviceResolutionOptions,
  buildReplayScriptPlatformFlags,
  readScriptReplaySelection,
} from '@agent-device/replay-port/replay-script-selection';

export type ReplayTargetDeviceResolution = {
  flags: CommandFlags;
  options: ResolveTargetDeviceOptions | undefined;
};

/** The source declares that no step can reach a device, so the replay locks only its session. */
type DevicelessReplay = 'deviceless';

type ReplaySourceRead =
  | Readonly<{ format: 'ad'; source: string }>
  | Readonly<{ format: 'backend'; inspection: ReplaySourceInspection }>;

/**
 * Finds a static first app target for fresh replay binding. Request binding
 * must leave a first deep-link or dynamic open to normal device resolution.
 * A resume keeps normal selector resolution, unless its backend declares
 * that the run reaches no device.
 *
 * #1802: reads the request's replay script source bundle, never the
 * filesystem. Before that this opened the caller's path here too, so against a
 * remote daemon it silently no-opped (the read threw and the catch below
 * swallowed it) and every remote replay lost its pre-binding.
 *
 * The Maestro engine loads only once the entry resolves to a flow: request
 * binding is in the daemon's startup closure, and most replays are `.ad`.
 */
export async function buildReplayTargetDeviceResolution(
  req: DaemonRequest,
  env: EnvMap,
): Promise<ReplayTargetDeviceResolution | DevicelessReplay | undefined> {
  const read = await readReplaySource(req, req.flags?.platform);
  if (!read) return undefined;
  if (read.format === 'backend' && isDevicelessInspection(read.inspection)) return 'deviceless';
  if (req.flags?.replayFrom !== undefined) return undefined;
  if (read.format === 'backend') {
    return {
      flags: req.flags ?? {},
      options: buildMaestroReplayTargetDeviceResolutionOptions(
        read.inspection.appTarget,
        req.flags?.platform,
        env,
      ),
    };
  }
  return await readAdvisoryResolution(async () =>
    readAdScriptResolution(read.source, req.flags, env),
  );
}

/** True when the replay's backend declares that no step of this request's run reaches a device. */
export async function isDevicelessReplay(
  req: DaemonRequest,
  platform: CommandFlags['platform'],
): Promise<boolean> {
  const read = await readReplaySource(req, platform);
  return read?.format === 'backend' && isDevicelessInspection(read.inspection);
}

/** Only an explicit declaration opts out: a plugin built before the field reports none. */
function isDevicelessInspection(inspection: ReplaySourceInspection): boolean {
  return inspection.needsDevice === false;
}

/** `platform` is the one the run will use, which decides the branches it can take. */
async function readReplaySource(
  req: DaemonRequest,
  platform: CommandFlags['platform'],
): Promise<ReplaySourceRead | undefined> {
  if (req.command !== 'replay') return undefined;
  const bundle = req.flags?.replayScriptSource;
  if (!bundle) return undefined;
  return await readAdvisoryResolution(async (): Promise<ReplaySourceRead> => {
    const source = readReplayScriptSourceFile(bundle, bundle.entry);
    const backendId = resolveReplayFormat(bundle.entry, req.flags?.replayBackend);
    if (backendId === 'ad') return { format: 'ad', source };
    return {
      format: 'backend',
      inspection: await inspectBackendSource(backendId, source, bundle, platform),
    };
  });
}

async function inspectBackendSource(
  backendId: ReplayBackendId,
  source: string,
  bundle: ReplayScriptSourceBundle,
  platform: CommandFlags['platform'],
): Promise<ReplaySourceInspection> {
  // Function-scoped through the #3377 registry: request binding sits in the daemon's startup
  // closure, and the engine sits one thunk behind the backend.
  const backend: ReplayBackend = await (
    await import('@agent-device/replay-port/replay-backend-registry')
  ).getReplayBackend(backendId);
  return backend.inspectSource(source, bundle.entry, {
    platform,
    readSource: (resolvedPath) =>
      Object.hasOwn(bundle.files, resolvedPath) ? bundle.files[resolvedPath] : undefined,
  });
}

function readAdScriptResolution(
  source: string,
  flags: DaemonRequest['flags'],
  env: EnvMap,
): ReplayTargetDeviceResolution | undefined {
  const parsed = parseReplayInput(source, flags);
  const selection = readScriptReplaySelection(parsed.actions);
  if (!selection.appTarget) return undefined;
  const scriptFlags = buildReplayScriptPlatformFlags(flags, parsed.actions);
  const platform = scriptFlags.platform ?? parsed.metadata.platform;
  return {
    flags:
      platform && scriptFlags.platform === undefined ? { ...scriptFlags, platform } : scriptFlags,
    options: adScriptTargetOptions(platform, selection.appTarget, env),
  };
}

/**
 * The app the script opens first informs the device its replay locks: an iOS simulator that has it
 * installed, or on the Mac its app device (ADR 0035), so the replay locks that app and not the host.
 */
function adScriptTargetOptions(
  platform: string | undefined,
  appTarget: string,
  env: EnvMap,
): ReplayTargetDeviceResolution['options'] {
  if (platform === 'ios') return appTargetResolutionOptions(appTarget, env);
  // A macOS replay names an app device, never a web session.
  if (platform === 'macos')
    return buildOpenTargetDeviceResolutionOptions(appTarget, env, undefined);
  return undefined;
}

async function readAdvisoryResolution<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    // Parsing and validation stay in the replay handler. Lock binding is only
    // advisory, so an unreadable/invalid plan must not mask its real error. The
    // whole probe sits behind this guard, including the wire bundle's entry and
    // format, which the request boundary only checks as an object.
    return undefined;
  }
}
