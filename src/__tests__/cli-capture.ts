import fs from 'node:fs';
import { runCli } from '../cli.ts';
import type { DaemonRequest, DaemonResponse, sendToDaemon } from '@agent-device/daemon-client';
import { installIsolatedCliTestEnv } from './cli-test-env.ts';
import {
  bindTestCommandHost,
  mkdtempForTestSync,
  beginStderrCapture,
  beginStdoutCapture,
} from '@agent-device/test-kit';

// Every suite that imports this runs its tests as a command host.
bindTestCommandHost();

class ExitSignal extends Error {
  public readonly code: number;

  constructor(code: number) {
    super(`EXIT_${code}`);
    this.code = code;
  }
}

export type CapturedDaemonRequest = Omit<DaemonRequest, 'token'>;
type DaemonTransportOptions = Parameters<typeof sendToDaemon>[1];

export type CapturedCliRun = {
  code: number | null;
  stdout: string;
  stderr: string;
  calls: CapturedDaemonRequest[];
  transportOptions: DaemonTransportOptions[];
};

export type CliCaptureOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stateDirPrefix?: string;
  passthroughBufferWrites?: boolean;
  useRealDaemonClient?: boolean;
  sendToDaemon?: (
    req: CapturedDaemonRequest,
    options?: DaemonTransportOptions,
  ) => Promise<DaemonResponse>;
  defaultResponse?: DaemonResponse;
  /** `false` leaves the hosted readiness check of a `connect` run to the responder. */
  hostedReadiness?: boolean;
};

/**
 * What a healthy hosted daemon answers to the readiness check of `connect cloud`: a lease, one booted
 * virtual device, and a `settings text-size` read. Undefined for any other request.
 */
export function hostedReadinessReply(req: CapturedDaemonRequest): DaemonResponse | undefined {
  const platform = req.flags?.platform === 'android' ? 'android' : 'ios';
  if (req.command === 'lease_allocate' || req.command === 'lease_heartbeat') {
    return hostedLeaseReply(req, platform);
  }
  if (req.command === 'devices' && req.session?.endsWith('-readiness')) {
    return { ok: true, data: { devices: [hostedProbeDevice(platform)] } };
  }
  if (req.command === 'settings' && req.positionals?.[0] === 'text-size' && !req.positionals[1]) {
    const platformValue = platform === 'ios' ? 'UICTContentSizeCategoryL' : '1.0';
    return { ok: true, data: { setting: 'text-size', category: 'large', platformValue } };
  }
  return undefined;
}

function hostedLeaseReply(req: CapturedDaemonRequest, platform: 'ios' | 'android'): DaemonResponse {
  const meta = req.meta ?? {};
  return {
    ok: true,
    data: {
      lease: {
        leaseId: typeof meta.leaseId === 'string' ? meta.leaseId : 'hosted-lease-1',
        tenantId: meta.tenantId,
        runId: meta.runId,
        backend: meta.leaseBackend ?? `${platform}-instance`,
        leaseProvider: meta.leaseProvider,
        clientId: meta.clientId,
        deviceKey: meta.deviceKey,
        created: req.command === 'lease_allocate',
      },
    },
  };
}

function hostedProbeDevice(platform: 'ios' | 'android') {
  const ios = platform === 'ios';
  return {
    platform,
    target: 'mobile',
    kind: ios ? 'simulator' : 'emulator',
    id: ios ? 'HOSTED-SIM-1' : 'emulator-5554',
    name: 'Hosted device',
    booted: true,
  };
}

type CliCaptureResponder = (
  req: CapturedDaemonRequest,
  options?: DaemonTransportOptions,
) => Promise<DaemonResponse>;

export async function runCliCapture(
  argv: string[],
  responderOrOptions: CliCaptureResponder | CliCaptureOptions = {},
  extraOptions: CliCaptureOptions = {},
): Promise<CapturedCliRun> {
  const options =
    typeof responderOrOptions === 'function'
      ? { ...extraOptions, sendToDaemon: responderOrOptions }
      : { ...extraOptions, ...(responderOrOptions ?? {}) };
  let code: number | null = null;
  const calls: CapturedDaemonRequest[] = [];
  const transportOptions: DaemonTransportOptions[] = [];
  const stateDir = options.stateDirPrefix ? mkdtempForTestSync(options.stateDirPrefix) : undefined;

  const originalExit = process.exit;
  const originalCwd = process.cwd();
  const restoreEnv = installIsolatedCliTestEnv({
    ...(options.env ?? {}),
    ...(stateDir ? { AGENT_DEVICE_STATE_DIR: stateDir } : {}),
  });

  if (options.cwd) {
    process.chdir(options.cwd);
  }

  (process as any).exit = ((nextCode?: number) => {
    throw new ExitSignal(nextCode ?? 0);
  }) as typeof process.exit;
  const stdoutCapture = beginStdoutCapture({
    passthroughBufferWrites: options.passthroughBufferWrites,
  });
  const stderrCapture = beginStderrCapture({
    passthroughBufferWrites: options.passthroughBufferWrites,
  });

  const sendToDaemon = async (
    req: CapturedDaemonRequest,
    daemonOptions?: DaemonTransportOptions,
  ): Promise<DaemonResponse> => {
    calls.push(req);
    transportOptions.push(daemonOptions);
    if (options.sendToDaemon) {
      return await options.sendToDaemon(req, daemonOptions);
    }
    const readiness =
      argv[0] === 'connect' && options.hostedReadiness !== false
        ? hostedReadinessReply(req)
        : undefined;
    return readiness ?? options.defaultResponse ?? { ok: true, data: {} };
  };

  try {
    await runCli(argv, options.useRealDaemonClient ? undefined : { sendToDaemon });
  } catch (error) {
    if (error instanceof ExitSignal) code = error.code;
    else throw error;
  } finally {
    restoreEnv();
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
    process.exit = originalExit;
    stdoutCapture.restore();
    stderrCapture.restore();
    process.chdir(originalCwd);
  }

  return {
    code,
    stdout: stdoutCapture.read(),
    stderr: stderrCapture.read(),
    calls,
    transportOptions,
  };
}
