import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { INTERNAL_COMMANDS } from '@agent-device/command-registry/catalog';
import { validateAndNormalizeBatchSteps } from '@agent-device/command-registry/batch';
import { DEFAULT_BATCH_MAX_STEPS } from '@agent-device/contracts/command';
import type { DaemonRequest } from '../core/daemon-request.ts';
import { remoteScriptOpen } from '../core/session-script-publication-capability.ts';
import { assertReplayScriptSourcesWithinLimit } from '@agent-device/replay-port/script-source';
import type { DeviceInfo } from '@agent-device/kernel/device';

const REMOTE_HOST_INPUT_REASONS = {
  // A remote request supplied a host path or other host input (`details.field`), which a remote
  // daemon refuses.
  denied: { reason: 'REMOTE_HOST_INPUT_DENIED' },
  // The managed browser cannot confine a remote tenant's requests to public destinations.
  webNetworkUnenforced: { reason: 'remote_web_public_network_unenforced' },
  // A request tried to reuse a web session opened under the other browser network policy.
  webConfinementMismatch: { reason: 'remote_web_session_confinement_mismatch' },
} as const satisfies ReasonTable<'remote daemon'>;

export function assertWebSessionConfinement(
  request: DaemonRequest,
  device: DeviceInfo,
  existing: { webConfinement?: 'public-network' } | undefined,
): void {
  if (device.platform !== 'web' || request.command === 'close' || !existing) return;
  if (
    (existing.webConfinement === 'public-network') ===
    (request.internal?.publicNetworkOnly === true)
  )
    return;
  throw new AppError('UNSUPPORTED_OPERATION', 'The web session has a different network policy.', {
    reason: REMOTE_HOST_INPUT_REASONS.webConfinementMismatch.reason,
    retriable: false,
  });
}

/** Require the trusted request scope to bind the managed confined web provider. */
export function assertRemoteWebDeviceAdmitted(
  request: DaemonRequest,
  device: DeviceInfo,
  confinedWebProviderBound = false,
): void {
  if (
    !request.internal?.publicNetworkOnly ||
    device.platform !== 'web' ||
    request.command === 'close'
  ) {
    return;
  }
  if (confinedWebProviderBound) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'Remote web sessions are unavailable because the managed browser cannot enforce public-network access.',
    { reason: REMOTE_HOST_INPUT_REASONS.webNetworkUnenforced.reason, retriable: false },
  );
}

const HOST_PATH_FIELDS = [
  'sessionSaveScript',
  'launchConsole',
  'baseline',
  'stepsFile',
  'searchPath',
  'metroProjectRoot',
  'metroRuntimeFile',
  'iosXctestrunFile',
  'iosXctestDerivedDataPath',
  'iosXctestEnvDir',
  'iosSimulatorDeviceSet',
] as const;

/** Remote callers choose client destinations; only the daemon chooses host output paths. */
export function restrictRemoteHostInputs(request: DaemonRequest): DaemonRequest {
  if (!request.internal?.publicNetworkOnly) return request;
  if (request.command === 'replay' || request.command === 'test') {
    assertReplayScriptSourcesWithinLimit(request.flags as Record<string, unknown> | undefined);
  }
  const fields = [request.flags, request.input, request.runtime];
  assertRemoteHostToolingInputs(request, fields);
  return restrictRemoteOutputInputs(request, fields);
}

function restrictRemoteOutputInputs(
  request: DaemonRequest,
  fields: Array<object | undefined>,
): DaemonRequest {
  const { cwd: _cwd, ...meta } = request.meta ?? {};
  const { out: _out, artifactsDir: _artifactsDir, ...flags } = request.flags ?? {};
  const { artifactsDir: _inputArtifactsDir, ...input } = request.input ?? {};
  if (request.command === 'batch') return restrictRemoteBatchSteps({ ...request, flags, meta });
  if (request.command === 'test') {
    return { ...request, flags, ...(request.input ? { input } : {}), meta };
  }
  if (!['screenshot', 'record', 'perf', 'trace'].includes(request.command))
    return restrictRemoteOrdinaryOutput(request, fields, meta);
  return restrictRemoteCaptureOutput({
    ...request,
    flags,
    ...(request.input ? { input } : {}),
    meta,
  });
}

function restrictRemoteOrdinaryOutput(
  request: DaemonRequest,
  fields: Array<object | undefined>,
  meta: DaemonRequest['meta'],
): DaemonRequest {
  if (fields.some((record) => record && Object.hasOwn(record, 'out')))
    throw remoteHostInputDenied('out');
  if (fields.some((record) => record && Object.hasOwn(record, 'artifactsDir')))
    throw remoteHostInputDenied('artifactsDir');
  return { ...request, meta };
}

function assertRemoteHostToolingInputs(
  request: DaemonRequest,
  fields: Array<object | undefined>,
): void {
  const hostPath = HOST_PATH_FIELDS.find((field) =>
    fields.some((record) => record && Object.hasOwn(record, field)),
  );
  // A remote recording names no host path: the client keeps its destination and sends the
  // publication ID it minted (ADR 0016).
  const remoteScript =
    request.command === 'open' &&
    request.flags?.saveScript === true &&
    remoteScriptOpen(request.meta) !== undefined;
  const invalidScript = fields.some(
    (record) =>
      record && Object.hasOwn(record, 'saveScript') && (record !== request.flags || !remoteScript),
  );
  if (invalidScript) throw remoteHostInputDenied('saveScript', REMOTE_SCRIPT_PUBLICATION_HINT);
  if (hostPath === 'sessionSaveScript' || request.command === INTERNAL_COMMANDS.sessionSaveScript) {
    throw remoteHostInputDenied(hostPath ?? 'command', REMOTE_SCRIPT_PUBLICATION_HINT);
  }
  if (hostPath) throw remoteHostInputDenied(hostPath);
  const hostArgument = findRemoteFileUrlInput(request) ?? findRemoteHostArgument(request);
  if (hostArgument) throw remoteHostInputDenied(hostArgument);
}

function findRemoteFileUrlInput(request: DaemonRequest): string | undefined {
  const fields = [request.flags, request.input, request.runtime];
  if (fields.some((record) => isFileUrl(record?.launchUrl))) return 'launchUrl';
  if (request.command !== 'open') return undefined;
  if (request.positionals?.some(isFileUrl)) return 'url';
  return ['app', 'url'].find((field) => isFileUrl(request.input?.[field]));
}

/** Positional forms that name a daemon host file. Remote callers upload binaries and inline payloads. */
function findRemoteHostArgument(request: DaemonRequest): string | undefined {
  const positionals = request.positionals ?? [];
  const uploadedArtifactId = request.meta?.uploadedArtifactId;
  const hasUpload = typeof uploadedArtifactId === 'string' && uploadedArtifactId.length > 0;
  if (request.meta?.installSource?.kind === 'path' && !hasUpload) return 'installSource';
  switch (request.command) {
    case 'install':
    case 'reinstall':
      return hasUpload ? undefined : 'appPath';
    case 'push':
      return positionals[1] === undefined || isInlineJsonPayload(positionals[1])
        ? undefined
        : 'payload';
    case 'perf': {
      const template = perfTemplatePositional(positionals);
      return template && !REMOTE_XCTRACE_TEMPLATES.has(template) ? 'template' : undefined;
    }
  }
  return undefined;
}

function isFileUrl(value: unknown): boolean {
  return typeof value === 'string' && URL.parse(value)?.protocol === 'file:';
}

function isInlineJsonPayload(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('{') && trimmed.endsWith('}');
}

function perfTemplatePositional(positionals: string[]): string | undefined {
  const area = positionals[0]?.toLowerCase();
  if (area === 'cpu') return positionals[4];
  if (area === 'trace') return positionals[3];
  return undefined;
}

// xctrace resolves a template argument as a file before it resolves a name, so remote callers may
// name only the standard templates that `xcrun xctrace list templates` reports.
const REMOTE_XCTRACE_TEMPLATES: ReadonlySet<string> = new Set([
  'Activity Monitor',
  'Allocations',
  'Animation Hitches',
  'App Launch',
  'Audio System Trace',
  'CPU Counters',
  'CPU Profiler',
  'Core AI',
  'Data Persistence',
  'File Activity',
  'Foundation Models',
  'Game Memory',
  'Game Performance',
  'Game Performance Overview',
  'Leaks',
  'Logging',
  'Metal System Trace',
  'Network',
  'Power Profiler',
  'Processor Trace',
  'RealityKit Trace',
  'Swift Concurrency',
  'SwiftUI',
  'System Trace',
  'Time Profiler',
]);

function restrictRemoteBatchSteps(request: DaemonRequest): DaemonRequest {
  const flags = { ...request.flags };
  const steps = validateAndNormalizeBatchSteps(
    flags.batchSteps,
    flags.batchMaxSteps ?? DEFAULT_BATCH_MAX_STEPS,
  );
  flags.batchSteps = steps.map((step) => {
    if (step.flags?.saveScript !== undefined) {
      throw remoteHostInputDenied('saveScript', REMOTE_SCRIPT_PUBLICATION_HINT);
    }
    const restricted = restrictRemoteHostInputs({ ...request, ...step });
    return {
      ...step,
      positionals: restricted.positionals,
      flags: restricted.flags,
      input: restricted.input,
    };
  });
  return { ...request, flags };
}

function restrictRemoteCaptureOutput(request: DaemonRequest): DaemonRequest {
  const { path: _path, out: _out, outPath: _outPath, ...input } = request.input ?? {};
  return {
    ...request,
    positionals: remoteCapturePositionals(request),
    ...(request.input ? { input } : {}),
  };
}

function remoteCapturePositionals(request: DaemonRequest): string[] {
  const positionals = [...(request.positionals ?? [])];
  switch (request.command) {
    case 'screenshot':
      return [];
    case 'record':
    case 'trace':
      return positionals.slice(0, 1);
    case 'perf':
      if (positionals[0]?.toLowerCase() === 'cpu') return positionals.slice(0, 5);
      if (positionals[0]?.toLowerCase() === 'trace') return positionals.slice(0, 4);
  }
  return positionals;
}

const REMOTE_HOST_INPUT_HINT =
  'Omit host paths and download generated output artifacts by ID. Use a local daemon for host tooling.';
const REMOTE_SCRIPT_PUBLICATION_HINT =
  'Record with open --save-script=<path>: each recorded action and close refresh that file. Use a local daemon for session save-script.';

function remoteHostInputDenied(field: string, hint = REMOTE_HOST_INPUT_HINT): AppError {
  return new AppError('INVALID_ARGS', `Remote requests cannot supply the host input ${field}.`, {
    reason: REMOTE_HOST_INPUT_REASONS.denied.reason,
    field,
    retriable: false,
    hint,
  });
}
