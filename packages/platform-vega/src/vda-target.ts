import type { PlatformInteractiveProcess } from 'agent-device/plugins';
import {
  AppError,
  discloseDispatch,
  requireCommandSuccess,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import type { VegaCommandOptions, VegaCommandResult, VegaCommandRunner } from './command-host.ts';
import { memoizeUntilRejected } from './memo.ts';

/** Where a device shell for one Vega device opens: the SDK's `vda` and that device's serial in it. */
export type VdaTarget = Readonly<{ vda: string; serial: string }>;

/** The host ports the device route uses: the Vega CLI, one-shot `vda` calls, and an open `vda` shell. */
export type VdaLookupHost = Readonly<{
  commands: VegaCommandRunner;
  runVda(
    vda: string,
    args: readonly string[],
    options: VegaCommandOptions,
  ): Promise<VegaCommandResult>;
  openVda(vda: string, args: readonly string[]): Promise<PlatformInteractiveProcess>;
}>;

export type VdaTargetResolver = Readonly<{
  /**
   * Refuses, before any device command runs, when no `vda` shell reaches the device. A cancelled `signal` stops
   * this caller waiting; the shared lookup carries on for the others.
   */
  resolve(deviceId: string, signal?: AbortSignal): Promise<VdaTarget>;
  /** Drops a device's answer, so the next command looks it up again: its emulator port can change. */
  forget(deviceId: string): void;
}>;

const LOOKUP_TIMEOUT_MS = 20_000;

/** Why no device command can reach a Vega device: each device command runs in a `vda` shell. */
const VEGA_VDA_ROUTE_REASONS = {
  // The host has no `vda` on the Vega CLI's path.
  vdaNotFound: { reason: 'vega-vda-not-found' },
  // `vda devices` listed no device.
  deviceNotListed: { reason: 'vega-vda-device-not-listed' },
  // No single listed `vda` device reports the hostname the Vega CLI reports for this device.
  noMatchingHostname: { reason: 'vega-vda-no-matching-hostname' },
  // The Vega CLI reported no hostname for the device, so nothing could be matched to it.
  hostnameUnreadable: { reason: 'vega-vda-hostname-unreadable' },
} as const satisfies ReasonTable<'Vega vda route'>;

type VdaRouteReason =
  (typeof VEGA_VDA_ROUTE_REASONS)[keyof typeof VEGA_VDA_ROUTE_REASONS]['reason'];

/**
 * `vda` is adb underneath and names devices by adb serial. A TV connected over the network keeps
 * its `<ip>:<port>` serial in both tools, but the Virtual Device is `VirtualDevice` to the Vega CLI
 * and `emulator-<port>` to `vda`, next to any Android emulator on the same adb server. So a serial
 * `vda` does not list is matched by the hostname `vega device info` reports. A failed lookup is not
 * kept: the next command asks again, since the device may have connected meanwhile.
 */
export function createVdaTargetResolver(host: VdaLookupHost): VdaTargetResolver {
  const run = host.commands.run;
  let vdaExecutable: string | undefined;
  const targets = new Map<string, Promise<VdaTarget>>();

  const resolveTarget = async (deviceId: string): Promise<VdaTarget> => {
    vdaExecutable ??= await resolveVdaExecutable(run);
    const vda = vdaExecutable;
    if (!vda) throw vdaRouteError(deviceId, VEGA_VDA_ROUTE_REASONS.vdaNotFound.reason);
    const serials = await listVdaSerials(host, vda);
    if (serials.includes(deviceId)) return { vda, serial: deviceId };
    if (serials.length === 0) {
      throw vdaRouteError(deviceId, VEGA_VDA_ROUTE_REASONS.deviceNotListed.reason);
    }
    const lookupOptions = { allowFailure: true, timeoutMs: LOOKUP_TIMEOUT_MS } as const;
    const hostname = hostnameInDeviceInfo(
      await run(['device', 'info', '--device', deviceId], lookupOptions),
    );
    if (!hostname) {
      throw vdaRouteError(deviceId, VEGA_VDA_ROUTE_REASONS.hostnameUnreadable.reason);
    }
    const hostnames = await Promise.all(
      serials.map(async (serial) =>
        hostnameIn(await host.runVda(vda, ['-s', serial, 'shell', 'uname -n'], lookupOptions)),
      ),
    );
    const matches = serials.filter((_serial, index) => hostnames[index] === hostname);
    if (matches.length !== 1) {
      throw vdaRouteError(deviceId, VEGA_VDA_ROUTE_REASONS.noMatchingHostname.reason);
    }
    return { vda, serial: matches[0]! };
  };

  const answerFor = (deviceId: string): Promise<VdaTarget> =>
    memoizeUntilRejected(targets, deviceId, async () => await resolveTarget(deviceId));

  return {
    resolve: async (deviceId, signal) => await awaitWithSignal(answerFor(deviceId), signal),
    forget: (deviceId) => targets.delete(deviceId),
  };
}

const VDA_ROUTE_REASON_SET: ReadonlySet<unknown> = new Set(
  Object.values(VEGA_VDA_ROUTE_REASONS).map(({ reason }) => reason),
);

/** Whether `error` is a lookup refusing because no `vda` shell reaches the device; nothing was sent. */
export function isVdaRouteRefusal(error: unknown): boolean {
  return error instanceof AppError && VDA_ROUTE_REASON_SET.has(error.details?.reason);
}

function vdaRouteError(deviceId: string, reason: VdaRouteReason): AppError {
  const vdaMissing = reason === VEGA_VDA_ROUTE_REASONS.vdaNotFound.reason;
  return discloseDispatch(
    new AppError(
      vdaMissing ? 'TOOL_MISSING' : 'COMMAND_FAILED',
      vdaMissing
        ? 'vda was not found: Vega device commands run in a vda shell.'
        : `No vda shell reaches the Vega device ${deviceId}.`,
      {
        reason,
        deviceId,
        hint: vdaMissing
          ? 'Install the Vega SDK so `vega which vda` finds vda.'
          : 'Connect the device with vda connect <ip>:5555, or start the Vega Virtual Device, and check that vda devices lists it.',
      },
    ),
    'no',
  );
}

// A lookup that timed out or could not spawn throws: "no vda" and "could not ask" are different facts.
async function resolveVdaExecutable(run: VegaCommandRunner['run']): Promise<string | undefined> {
  const result = await run(['which', 'vda'], { allowFailure: true, timeoutMs: LOOKUP_TIMEOUT_MS });
  if (result.exitCode !== 0) return undefined;
  return lastLine(result.stdout);
}

async function listVdaSerials(host: VdaLookupHost, vda: string): Promise<string[]> {
  const result = await host.runVda(vda, ['devices'], {
    allowFailure: true,
    timeoutMs: LOOKUP_TIMEOUT_MS,
  });
  requireCommandSuccess(result, 'Failed to list devices over vda');
  return result.stdout
    .split(/\r?\n/)
    .map((line) => /^(\S+)\s+device$/.exec(line.trim())?.[1])
    .filter((serial): serial is string => serial !== undefined);
}

function hostnameInDeviceInfo(result: VegaCommandResult): string | undefined {
  if (result.exitCode !== 0) return undefined;
  const json = result.stdout.slice(result.stdout.indexOf('{'));
  try {
    const { hostname } = JSON.parse(json) as { hostname?: unknown };
    return typeof hostname === 'string' && hostname ? hostname : undefined;
  } catch {
    return undefined;
  }
}

function hostnameIn(result: VegaCommandResult): string | undefined {
  return result.exitCode === 0 ? lastLine(result.stdout) : undefined;
}

function lastLine(stdout: string): string | undefined {
  return stdout.trim().split(/\r?\n/).at(-1)?.trim() || undefined;
}
