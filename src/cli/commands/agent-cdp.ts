import { runCmdStreaming } from '@agent-device/host-kit/command';
import { AppError } from '@agent-device/kernel/errors';
import { isRemoteBridgeBackend } from './remote-bridge.ts';
import type { SessionRuntimeHints } from '@agent-device/kernel/contracts';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { resolveMetroAttachServer } from '@agent-device/react-native';
import { writeStderr, writeStdout } from '../process-exit.ts';

const AGENT_CDP_VERSION = '1.6.1';
export const AGENT_CDP_PACKAGE = `agent-cdp@${AGENT_CDP_VERSION}`;
const AGENT_CDP_BIN = 'agent-cdp';

type AgentCdpCommandOptions = {
  flags?: Pick<
    CliFlags,
    | 'leaseBackend'
    | 'leaseId'
    | 'metroProxyBaseUrl'
    | 'metroPublicBaseUrl'
    | 'runId'
    | 'session'
    | 'tenant'
  >;
  runtime?: SessionRuntimeHints;
  /** The session whose dev server `target list` looks up, and the machine its app reports from. */
  appServer?: { stateDir: string; session: string; host: HostEnvironment };
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export function buildAgentCdpNpmExecArgs(args: string[]): string[] {
  return ['exec', '--yes', '--package', AGENT_CDP_PACKAGE, '--', AGENT_CDP_BIN, ...args];
}

function hasExplicitUrl(args: string[]): boolean {
  return args.some((arg) => arg === '--url' || arg.startsWith('--url='));
}

export function shouldAgentCdpUseRemoteBridgeUrl(args: string[]): boolean {
  return (
    args[0] === 'target' && (args[1] === 'list' || args[1] === 'select') && !hasExplicitUrl(args)
  );
}

function normalizeCdpBaseUrl(value: string): string {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname.endsWith('/index.bundle')
    ? pathname.slice(0, -'/index.bundle'.length) || '/'
    : pathname || '/';
  return url.toString().replace(/\/+$/, '');
}

function resolveRemoteBridgeCdpUrl(flags: AgentCdpCommandOptions['flags']): string | null {
  const publicBaseUrl = flags?.metroPublicBaseUrl?.trim();
  if (publicBaseUrl) {
    return normalizeCdpBaseUrl(publicBaseUrl);
  }
  return null;
}

export function buildAgentCdpPassthroughArgs(
  args: string[],
  options: Pick<AgentCdpCommandOptions, 'flags' | 'runtime'> = {},
): string[] {
  if (!shouldAgentCdpUseRemoteBridgeUrl(args)) return args;
  if (!options.flags?.metroProxyBaseUrl || !isRemoteBridgeBackend(options.flags.leaseBackend)) {
    return args;
  }
  const cdpUrl = resolveRemoteBridgeCdpUrl(options.flags);
  if (!cdpUrl) {
    throw new AppError(
      'INVALID_ARGS',
      'cdp remote bridge target discovery requires a React Native dev-server public base URL.',
      {
        hint: 'Include metroPublicBaseUrl in the remote config so cdp can reach the local or tunneled Metro/Re.Pack CDP endpoint without bridge proxy authentication.',
      },
    );
  }
  return [...args, '--url', cdpUrl];
}

/**
 * Points `target list` at the dev server the session's app reports, so an app served from a
 * non-default port needs no `--url`. Without that report, the tool keeps its own default scan, which
 * also covers Chrome and Node targets.
 */
async function withAppReportedDevServer(
  args: string[],
  options: Pick<AgentCdpCommandOptions, 'appServer'>,
): Promise<string[]> {
  if (args[0] !== 'target' || args[1] !== 'list' || hasExplicitUrl(args)) return args;
  const { appServer } = options;
  if (!appServer) return args;
  const resolved = await resolveMetroAttachServer(
    { stateDir: appServer.stateDir, session: appServer.session },
    appServer.host,
  ).catch(() => undefined);
  // Only the app's own address is host-reachable by construction. A binding can name an address the
  // device dials, such as an emulator's 10.0.2.2, which this machine cannot reach.
  return resolved?.resolvedBy === 'app-reported'
    ? [...args, '--url', normalizeCdpBaseUrl(resolved.serverUrl.toString())]
    : args;
}

export async function runAgentCdpCommand(
  args: string[],
  options: AgentCdpCommandOptions,
): Promise<number> {
  const passthroughArgs = await withAppReportedDevServer(
    buildAgentCdpPassthroughArgs(args, options),
    options,
  );
  const result = await runCmdStreaming('npm', buildAgentCdpNpmExecArgs(passthroughArgs), {
    cwd: options.cwd,
    env: options.env,
    allowFailure: true,
    // The child prints page-controlled text (target titles, console messages), so its output is escaped like every CLI
    // write. Chunks arrive decoded by the stream's UTF-8 decoder, so a sequence split across chunks stays whole.
    onStdoutChunk: (chunk) => {
      writeStdout(chunk);
    },
    onStderrChunk: (chunk) => {
      writeStderr(chunk);
    },
  });
  return result.exitCode;
}
