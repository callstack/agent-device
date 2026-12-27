import type { DoctorCheck, DoctorKind } from '@agent-device/contracts/observability';
import { runCmd } from '@agent-device/host-kit/command';

const METRO_PROBE_TIMEOUT_MS = 1500;
const METRO_PROCESS_LOOKUP_TIMEOUT_MS = 1500;

export type MetroProcessInfo = {
  pid: number;
  cwd?: string;
};

type MetroProbeOptions = {
  signal?: AbortSignal;
  resolveProcessInfo?: (host: string, port: number) => Promise<MetroProcessInfo | undefined>;
};

export async function probeMetro(
  host: string,
  port: number,
  kind: DoctorKind,
  options: MetroProbeOptions = {},
): Promise<DoctorCheck> {
  const url = `http://${host}:${port}/status`;
  try {
    const timeout = AbortSignal.timeout(METRO_PROBE_TIMEOUT_MS);
    const response = await fetch(url, {
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const text = await response.text();
    const running = response.ok && text.toLowerCase().includes('packager-status:running');
    const processInfo = running
      ? await resolveMetroProcessInfoSafely(host, port, options)
      : undefined;
    return {
      id: 'metro',
      status: running ? 'pass' : 'warn',
      summary: running
        ? metroRunningSummary(url, processInfo)
        : `React Native dev server responded at ${url}, but did not report packager-status:running.`,
      hint: running
        ? undefined
        : 'Verify this is the Metro/Re.Pack instance for the target app, or restart the dev server.',
      evidence: {
        url,
        statusCode: response.status,
        body: text.slice(0, 120),
        kind,
        ...(processInfo ? { process: processInfo } : {}),
      },
    };
  } catch (error) {
    return {
      id: 'metro',
      status: kind === 'auto' ? 'warn' : 'fail',
      summary: `React Native dev server is not reachable at ${url}.`,
      hint: 'Start Metro or Re.Pack for this project. For non-default endpoints, launch with open --metro-host/--metro-port, or run metro prepare with --public-base-url/--proxy-base-url before retrying doctor.',
      command: `curl -fsS ${url}`,
      evidence: { url, error: error instanceof Error ? error.message : String(error), kind },
    };
  }
}

async function resolveMetroProcessInfoSafely(
  host: string,
  port: number,
  options: MetroProbeOptions,
): Promise<MetroProcessInfo | undefined> {
  try {
    return options.resolveProcessInfo
      ? await options.resolveProcessInfo(host, port)
      : await resolveMetroProcessInfo(host, port, options.signal);
  } catch {
    return undefined;
  }
}

function metroRunningSummary(url: string, processInfo: MetroProcessInfo | undefined): string {
  if (processInfo?.cwd) {
    return `React Native dev server is reachable at ${url} (cwd: ${processInfo.cwd}).`;
  }
  return `React Native dev server is reachable at ${url}.`;
}

async function resolveMetroProcessInfo(
  host: string,
  port: number,
  signal?: AbortSignal,
): Promise<MetroProcessInfo | undefined> {
  if (!isLocalHost(host)) return undefined;
  const pid = await findListeningProcessId(port, signal);
  if (pid === undefined) return undefined;
  return { pid, cwd: await readProcessCwd(pid, signal) };
}

function isLocalHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0';
}

async function findListeningProcessId(
  port: number,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const result = await runCmd('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], {
    signal,
    allowFailure: true,
    timeoutMs: METRO_PROCESS_LOOKUP_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) return undefined;
  return result.stdout
    .split('\n')
    .map((line) => (line.startsWith('p') ? Number.parseInt(line.slice(1), 10) : Number.NaN))
    .find((pid) => Number.isInteger(pid) && pid > 0);
}

async function readProcessCwd(pid: number, signal?: AbortSignal): Promise<string | undefined> {
  const result = await runCmd('lsof', ['-nP', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
    signal,
    allowFailure: true,
    timeoutMs: METRO_PROCESS_LOOKUP_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) return undefined;
  return result.stdout
    .split('\n')
    .find((line) => line.startsWith('n') && line.length > 1)
    ?.slice(1);
}
