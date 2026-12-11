import type { PlatformHost } from 'agent-device/plugins';
import {
  createRequestCanceledError,
  requireCommandSuccess,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { VegaCommandOptions, VegaCommandResult, VegaCommandRunner } from './command-host.ts';

/** Where a device shell for one Vega device opens: the SDK's `vda` and that device's serial in it. */
export type VdaTarget = Readonly<{ vda: string; serial: string }>;

/** The host ports a lookup uses: the Vega CLI, a `vda` call, and the diagnostic stream. */
export type VdaLookupHost = Readonly<{
  commands: VegaCommandRunner;
  runVda(
    vda: string,
    args: readonly string[],
    options: VegaCommandOptions & Readonly<{ stdin?: string }>,
  ): Promise<VegaCommandResult>;
  emitDiagnostic: PlatformHost['emitDiagnostic'];
}>;

export type VdaTargetResolver = Readonly<{
  /** A cancelled `signal` stops this caller waiting; the shared lookup carries on for the others. */
  resolve(deviceId: string, signal?: AbortSignal): Promise<VdaTarget | undefined>;
  /** Drops a device's answer, so the next command looks it up again: its emulator port can change. */
  forget(deviceId: string): void;
}>;

const LOOKUP_TIMEOUT_MS = 20_000;

/** A found target is kept until its shell closes; a fallback is looked up again after this, since `vda` may recover. */
const FALLBACK_RETRY_MS = 30_000;

/** Why a device keeps the slower `vega device run-cmd` route instead of an open `vda` shell. */
const VEGA_VDA_FALLBACK_REASONS = {
  // The host has no `vda` on the Vega CLI's path.
  vdaNotFound: { reason: 'vega-vda-not-found' },
  // `vda devices` listed no device.
  deviceNotListed: { reason: 'vega-vda-device-not-listed' },
  // No single listed `vda` device reports the hostname the Vega CLI reports for this device.
  noMatchingHostname: { reason: 'vega-vda-no-matching-hostname' },
  // The device's own hostname could not be read, so nothing could be matched to it.
  hostnameUnreadable: { reason: 'vega-vda-hostname-unreadable' },
  // A lookup threw; `error` carries its message.
  lookupFailed: { reason: 'vega-vda-lookup-failed' },
} as const satisfies ReasonTable<'Vega vda route'>;

type VdaFallback = Readonly<{
  reason: (typeof VEGA_VDA_FALLBACK_REASONS)[keyof typeof VEGA_VDA_FALLBACK_REASONS]['reason'];
  error?: string;
}>;

/**
 * `vda` is adb underneath and names devices by adb serial. A TV connected over the network keeps
 * its `<ip>:<port>` serial in both tools, but the Virtual Device is `VirtualDevice` to the Vega CLI
 * and `emulator-<port>` to `vda`, next to any Android emulator on the same adb server. So a serial
 * `vda` does not list is matched by the device's hostname. Answers undefined when the host has no
 * `vda` or no listed device is the one asked for; the caller then keeps `vega device run-cmd`, and
 * the first such answer for a device emits a `vega_vda_fallback` diagnostic naming the reason.
 */
export function createVdaTargetResolver(host: VdaLookupHost): VdaTargetResolver {
  const run = host.commands.run;
  let vdaExecutable: string | undefined;
  const targets = new Map<string, Promise<VdaTarget | undefined>>();

  const resolveTarget = async (deviceId: string): Promise<VdaTarget | VdaFallback> => {
    vdaExecutable ??= await resolveVdaExecutable(run);
    const vda = vdaExecutable;
    if (!vda) return { reason: VEGA_VDA_FALLBACK_REASONS.vdaNotFound.reason };
    const serials = await listVdaSerials(host, vda);
    if (serials.includes(deviceId)) return { vda, serial: deviceId };
    if (serials.length === 0) return { reason: VEGA_VDA_FALLBACK_REASONS.deviceNotListed.reason };
    const lookupOptions = { allowFailure: true, timeoutMs: LOOKUP_TIMEOUT_MS } as const;
    const deviceHostname = await run(
      ['device', 'run-cmd', '--device', deviceId, '--command', 'uname -n'],
      lookupOptions,
    );
    const hostname = hostnameIn(deviceHostname);
    if (!hostname) {
      return { reason: VEGA_VDA_FALLBACK_REASONS.hostnameUnreadable.reason };
    }
    const hostnames = await Promise.all(
      serials.map(async (serial) =>
        hostnameIn(await host.runVda(vda, ['-s', serial, 'shell', 'uname -n'], lookupOptions)),
      ),
    );
    const matches = serials.filter((_serial, index) => hostnames[index] === hostname);
    return matches.length === 1
      ? { vda, serial: matches[0]! }
      : { reason: VEGA_VDA_FALLBACK_REASONS.noMatchingHostname.reason };
  };

  const lookUp = async (deviceId: string): Promise<VdaTarget | undefined> => {
    const outcome = await resolveTarget(deviceId).catch((error: unknown): VdaFallback => ({
      reason: VEGA_VDA_FALLBACK_REASONS.lookupFailed.reason,
      error: error instanceof Error ? error.message : String(error),
    }));
    if ('reason' in outcome) {
      host.emitDiagnostic({
        level: 'info',
        phase: 'vega_vda_fallback',
        data: { deviceId, ...outcome },
      });
      return undefined;
    }
    return outcome;
  };

  const answerFor = (deviceId: string): Promise<VdaTarget | undefined> => {
    const cached = targets.get(deviceId);
    if (cached) return cached;
    const answer = lookUp(deviceId);
    targets.set(deviceId, answer);
    void answer.then((target) => {
      if (target) return;
      setTimeout(() => {
        if (targets.get(deviceId) === answer) targets.delete(deviceId);
      }, FALLBACK_RETRY_MS).unref?.();
    });
    return answer;
  };

  return {
    resolve: async (deviceId, signal) => await untilAborted(answerFor(deviceId), signal),
    forget: (deviceId) => targets.delete(deviceId),
  };
}

async function untilAborted<T>(answer: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await answer;
  if (signal.aborted) throw createRequestCanceledError();
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(createRequestCanceledError());
    signal.addEventListener('abort', abort, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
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

function hostnameIn(result: VegaCommandResult): string | undefined {
  return result.exitCode === 0 ? lastLine(result.stdout) : undefined;
}

function lastLine(stdout: string): string | undefined {
  return stdout.trim().split(/\r?\n/).at(-1)?.trim() || undefined;
}
