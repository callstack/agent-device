import type { CommandName } from '@agent-device/command-surface';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type {
  AgentDeviceCapabilitiesResult,
  AgentDeviceDevice,
  AgentDeviceSession,
  AppCloseResult,
  AppDeployResult,
  AppInstallFromSourceResult,
  AppOpenResult,
  CommandRequestResult,
  DeviceSelectionMetadata,
  SessionCloseResult,
  SessionSaveScriptResult,
} from '@agent-device/contracts/client';
import type {
  AgentArtifactsResult,
  CloudArtifactsResult,
  DaemonArtifactsResult,
} from '@agent-device/contracts/observability';
import { isApksimSerial } from '@agent-device/kernel/device';
import { readCommandMessage } from '@agent-device/kernel/success-text';
import { escapeTerminalText } from '@agent-device/kernel/redaction';
import { snapshotCliOutput } from '../capture/output.ts';
import {
  appendWarningLinesText,
  type CliOutputFormatter,
  type CliOutputFormatterParams,
  messageCliOutput,
  messageOutput,
  resultOutput,
  type CliOutput,
  type CommandProgressState,
} from '../output-common.ts';

async function devicesCliOutput(result: AgentDeviceDevice[]): Promise<CliOutput> {
  const { serializeDevice } = await import('../output/result-serialization.ts');
  const data = { devices: result.map(serializeDevice) };
  return { data, text: result.map(formatDeviceLine).join('\n') };
}

async function capabilitiesCliOutput(result: AgentDeviceCapabilitiesResult): Promise<CliOutput> {
  const { serializeDevice } = await import('../output/result-serialization.ts');
  const data = {
    device: serializeDevice(result.device),
    availableCommands: result.availableCommands,
    // The `clipboard` halves ride independent routes on Android (#2685): a listed command alone
    // cannot say whether a read or a write will run, so the CLI carries the per-leg keys.
    ...(result.clipboardActions === undefined ? {} : { clipboardActions: result.clipboardActions }),
  };
  return {
    data,
    text: [
      `${formatDeviceLine(result.device)} supports ${result.availableCommands.length} commands:`,
      result.availableCommands.join(' '),
      ...(result.clipboardActions === undefined
        ? []
        : [
            `clipboard actions: read=${String(result.clipboardActions.read)} write=${String(result.clipboardActions.write)}`,
          ]),
    ].join('\n'),
  };
}

function appsCliOutput(params: {
  result: string[];
  appsFilter?: 'user-installed' | 'all';
}): CliOutput {
  const data = { apps: params.result };
  return {
    data,
    stderr:
      params.appsFilter === 'all'
        ? 'Showing all apps, including system apps.\n'
        : 'Showing user-installed apps or deferred provider app assets. Use --all to include system apps on a live device.\n',
    text:
      params.result.length > 0
        ? params.result.join('\n')
        : params.appsFilter === 'all'
          ? 'No apps found.'
          : 'No user apps or provider app assets found.',
  };
}

async function sessionCliOutput(
  result: { sessions: AgentDeviceSession[] } | { stateDir: string } | SessionSaveScriptResult,
): Promise<CliOutput> {
  if ('savedScript' in result) {
    return {
      data: result,
      text: `Published script: ${result.savedScript}\nSession remains active: ${result.session}\nActions: ${result.actionCount}`,
    };
  }
  if ('stateDir' in result) {
    return { data: result, text: result.stateDir };
  }
  const { serializeSessionListEntry } = await import('../output/result-serialization.ts');
  const data = { sessions: result.sessions.map(serializeSessionListEntry) };
  return { data, text: JSON.stringify(data, null, 2) };
}

export async function openCliOutput(
  result: AppOpenResult,
  reader: CliOutputFormatterParams['reader'] = 'terminal',
): Promise<CliOutput> {
  const { serializeOpenResult } = await import('../output/result-serialization.ts');
  const data = serializeOpenResult(result);
  const lines = [readCommandMessage(data)].filter((line): line is string => Boolean(line));
  if (reader === 'terminal' && typeof data.sessionStateDir === 'string') {
    lines.push(`Session state: ${data.sessionStateDir}`);
  }
  if (result.metroForwardedPort) {
    lines.push(
      `Metro forwarded from device localhost:${result.metroForwardedPort} to host localhost:${result.metroForwardedPort} until close or disconnect.`,
    );
  }
  // An open with a target: the composed initial snapshot renders through the SAME
  // path `snapshot -i` uses (label dedupe + interactive tree text), after the
  // open confirmation — the one-call promise holds on default stdout, not just
  // --json. The composed capture is interactive-only by construction.
  const snapshotOutput = await buildOpenInitialSnapshotOutput(result.snapshot);
  if (snapshotOutput) {
    data.snapshot = snapshotOutput.jsonData ?? snapshotOutput.data;
    // The nested snapshot is not the response, so the dispatcher never sees its warnings: they print here, once.
    const snapshotText = appendWarningLinesText(
      snapshotOutput.text,
      result.snapshot as unknown as Record<string, unknown>,
    );
    if (snapshotText) lines.push(snapshotText);
  }
  return {
    data,
    ...(snapshotOutput?.stderr ? { stderr: snapshotOutput.stderr } : {}),
    text: lines.join('\n') || null,
  };
}

async function buildOpenInitialSnapshotOutput(
  snapshot: AppOpenResult['snapshot'],
): Promise<CliOutput | null> {
  if (!snapshot || !Array.isArray(snapshot.nodes)) return null;
  return await snapshotCliOutput({
    result: snapshot as unknown as Parameters<typeof snapshotCliOutput>[0]['result'],
    interactiveOnly: true,
  });
}

async function closeCliOutput(result: AppCloseResult | SessionCloseResult): Promise<CliOutput> {
  const { serializeCloseResult } = await import('../output/result-serialization.ts');
  return messageCliOutput(serializeCloseResult(result));
}

function artifactsCliOutput(result: AgentArtifactsResult): CliOutput {
  if (isDaemonArtifactsResult(result)) {
    return {
      data: result,
      text: [
        ...(result.artifacts.length > 0
          ? result.artifacts.map(formatDaemonArtifactLine)
          : [result.message ?? 'No daemon artifacts available.']),
        ...(result.expired ?? []).map(formatExpiredArtifactLine),
      ].join('\n'),
    };
  }

  const emptyText = [result.message ?? `No cloud artifacts available for ${result.provider}.`];
  const retryCommand = formatCloudArtifactsRetryCommand(result);
  if (retryCommand) emptyText.push(`Retry: ${retryCommand}`);
  return {
    data: result,
    text:
      result.cloudArtifacts.length > 0
        ? [
            ...result.cloudArtifacts.map(formatCloudArtifactLine),
            ...(result.message ? [result.message] : []),
          ].join('\n')
        : emptyText.join('\n'),
  };
}

function isDaemonArtifactsResult(result: AgentArtifactsResult): result is DaemonArtifactsResult {
  return 'source' in result && result.source === 'daemon';
}

async function deployCliOutput(result: AppDeployResult): Promise<CliOutput> {
  const { serializeDeployResult } = await import('../output/result-serialization.ts');
  return messageCliOutput(serializeDeployResult(result));
}

async function installFromSourceCliOutput(result: AppInstallFromSourceResult): Promise<CliOutput> {
  const { serializeInstallFromSourceResult } = await import('../output/result-serialization.ts');
  return messageCliOutput(serializeInstallFromSourceResult(result));
}

function bootCliOutput(result: CommandRequestResult): CliOutput {
  const data = result as Record<string, unknown>;
  const platform = data.platform ?? 'unknown';
  const device = data.device ?? data.id ?? 'unknown';
  return { data, text: `Boot ready: ${device} (${platform})${bootPickNote(data.selection)}` };
}

/** Names a `--pick` choice, so a picked device never reads as the only match. */
function bootPickNote(selection: unknown): string {
  if (typeof selection !== 'object' || selection === null) return '';
  const { reason, candidateCount } = selection as Partial<DeviceSelectionMetadata>;
  return reason === 'newest-bootable-local'
    ? `, picked by --pick newest from ${candidateCount} matching devices`
    : '';
}

function shutdownCliOutput(result: CommandRequestResult): CliOutput {
  const data = result as Record<string, unknown>;
  const platform = data.platform ?? 'unknown';
  const device = data.device ?? data.id ?? 'unknown';
  const shutdown = data.shutdown;
  const success =
    shutdown && typeof shutdown === 'object' && 'success' in shutdown
      ? (shutdown as { success?: unknown }).success === true
      : false;
  const status = success ? 'Shutdown' : 'Shutdown failed';
  return { data, text: `${status}: ${device} (${platform})` };
}

export async function doctorCliOutput(
  result: CommandRequestResult,
  env: EnvMap,
  progress: CommandProgressState | undefined,
  stderrIsTTY: boolean,
): Promise<CliOutput> {
  const { formatDoctorCheckDetailLines, formatDoctorCheckSummaryLine } =
    await import('@agent-device/host-kit/doctor-lines');
  const { shouldColorStatusMarkers } = await import('@agent-device/host-kit/status-markers');
  const useColor = shouldColorStatusMarkers(env, stderrIsTTY);
  const data = result as Record<string, unknown>;
  // The text keeps its colored status markers, so it is written raw: every value in it is escaped here.
  const status = escapeTerminalText(typeof data.status === 'string' ? data.status : 'unknown');
  const lines = [`Doctor: ${status}`];
  const checks = readDoctorChecks(data.checks).map(escapeDoctorCheckText);

  // Progress streamed the per-check lines to stderr already; repeating them
  // below the summary would print every check twice.
  if (progress?.renderedToStderr) {
    const summary = typeof data.summary === 'string' ? data.summary : undefined;
    if (summary) lines.push(escapeTerminalText(summary));
  } else if (checks.length === 0) {
    const summary = typeof data.summary === 'string' ? data.summary : 'No blockers found.';
    lines.push(escapeTerminalText(summary));
  } else {
    for (const check of checks) {
      lines.push(formatDoctorCheckSummaryLine(check, { useColor }));
      lines.push(...formatDoctorCheckDetailLines(check));
    }
  }
  return { data, text: lines.join('\n'), terminalSafe: true };
}

/** A doctor check with its text fields escaped, for a line that is written raw. */
function escapeDoctorCheckText<T extends Record<string, unknown>>(check: T): T {
  return Object.fromEntries(
    Object.entries(check).map(([key, value]) => [
      key,
      typeof value === 'string' ? escapeTerminalText(value) : value,
    ]),
  ) as T;
}

export const managementCliOutputFormatters = {
  boot: resultOutput(bootCliOutput),
  shutdown: resultOutput(shutdownCliOutput),
  devices: resultOutput(devicesCliOutput),
  capabilities: resultOutput(capabilitiesCliOutput),
  doctor: ({ result, env, progress, stderrIsTTY }) =>
    doctorCliOutput(result as CommandRequestResult, env, progress, stderrIsTTY),
  apps: ({ input, result }) =>
    appsCliOutput({
      result: result as Parameters<typeof appsCliOutput>[0]['result'],
      appsFilter: input.appsFilter as Parameters<typeof appsCliOutput>[0]['appsFilter'],
    }),
  session: resultOutput(sessionCliOutput),
  artifacts: resultOutput(artifactsCliOutput),
  open: ({ result, reader }) => openCliOutput(result as AppOpenResult, reader),
  close: resultOutput(closeCliOutput),
  install: resultOutput(deployCliOutput),
  reinstall: resultOutput(deployCliOutput),
  'install-from-source': resultOutput(installFromSourceCliOutput),
  prepare: messageOutput,
  viewport: messageOutput,
} as const satisfies Partial<Record<CommandName, CliOutputFormatter>>;

function formatDeviceLine(device: AgentDeviceDevice): string {
  const kind = ` ${device.kind}`;
  const target = device.target ? ` target=${device.target}` : '';
  const model = device.model ? ` model=${JSON.stringify(device.model)}` : '';
  const osVersion = device.osVersion ? ` os=${device.osVersion}` : '';
  const booted = typeof device.booted === 'boolean' ? ` booted=${device.booted}` : '';
  // Commands select an app simulator only by its serial, which its name does not show.
  const serial = isApksimSerial(device.id) ? ` serial=${device.id}` : '';
  const claimed = device.claimedBy
    ? ` claimed by session "${device.claimedBy.session}" in ${device.claimedBy.workspace}`
    : '';
  return `${device.name} (${device.platform}${kind}${target}${model}${osVersion})${booted}${serial}${claimed}`;
}

function formatCloudArtifactLine(artifact: CloudArtifactsResult['cloudArtifacts'][number]): string {
  const url = artifact.url ? ` ${artifact.url}` : '';
  const availability = artifact.availability ? ` ${artifact.availability}` : '';
  const id = artifact.artifactId ? ` id=${artifact.artifactId}` : '';
  return `${artifact.kind}: ${artifact.name}${availability}${url}${id}`;
}

function formatDaemonArtifactLine(artifact: DaemonArtifactsResult['artifacts'][number]): string {
  const type = artifact.artifactType ? ` (${artifact.artifactType})` : '';
  return `${artifact.filename}${type}: ${artifact.mimeType} ${artifact.sizeBytes} bytes id=${artifact.id}`;
}

function formatExpiredArtifactLine(
  artifact: NonNullable<DaemonArtifactsResult['expired']>[number],
): string {
  return `${artifact.filename ?? artifact.id}: expired (${artifact.reason}) id=${artifact.id}`;
}

function formatCloudArtifactsRetryCommand(result: CloudArtifactsResult): string | undefined {
  if (!result.providerSessionId) return undefined;
  return `agent-device artifacts ${result.providerSessionId} --provider ${result.provider} --json`;
}

function readDoctorChecks(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter(
        (check): check is Record<string, unknown> =>
          Boolean(check) && typeof check === 'object' && !Array.isArray(check),
      )
    : [];
}
