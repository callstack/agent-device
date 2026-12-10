import path from 'node:path';
import { isRecord } from '@agent-device/kernel/record';
import {
  AppError,
  defaultHintForCode,
  normalizeError,
  toAppErrorCode,
} from '@agent-device/kernel/errors';
import { namesSessionExplicitly } from '@agent-device/kernel/contracts';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import {
  emitDiagnostic,
  flushDiagnosticsToSessionFile,
  getDiagnosticsMeta,
} from '@agent-device/host-kit/diagnostics';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { CommandFlags } from '@agent-device/contracts/command';
import { hasExplicitDeviceSelector } from '../core/device/device-selector-intent.ts';
import type {
  DaemonArtifact,
  DaemonResponse,
  DaemonResponseData,
} from '@agent-device/kernel/contracts';
import { isDeviceRotation, type DeviceRotation } from '@agent-device/contracts/device';
import type { TrackDownloadableArtifact } from '../resources/artifact-tracking.ts';
import {
  captureOutputOwnership,
  captureOutputTenantId,
  daemonDeliveredArtifact,
} from '../core/capture-output-ownership.ts';

/** A response artifact plus the capture facts the inventory reports beside it. */
type PendingArtifact = DaemonArtifact & {
  displayRotation?: DeviceRotation;
  deleteAfterDownload?: boolean;
};

type DaemonFailureResponse = Extract<DaemonResponse, { ok: false }>;

/** Every identity selector the request carries, in the order the CLI accepts them. */
function deviceSelectorFlags(
  flags: CommandFlags | undefined,
): Array<{ flag: 'device' | 'udid' | 'serial'; value: string }> {
  if (!flags) return [];
  const selectors: Array<{ flag: 'device' | 'udid' | 'serial'; value: string }> = [];
  for (const flag of ['device', 'udid', 'serial'] as const) {
    const value = flags[flag];
    if (typeof value === 'string' && value.trim().length > 0) selectors.push({ flag, value });
  }
  return selectors;
}

/**
 * A no-session refusal from a request that already named its device must not tell the caller to
 * pass a selector it already passed. The default hint is replaced only when the request carries an
 * identity selector and did not name a session explicitly; a producer-set hint always wins.
 */
function sessionSelectorOpenHint(
  req: DaemonRequest,
  code: string,
  existingHint: string | undefined,
): string | undefined {
  if (code !== 'SESSION_NOT_FOUND') return undefined;
  if (namesSessionExplicitly(req)) return undefined;
  if (!hasExplicitDeviceSelector(req.flags)) return undefined;
  if (existingHint !== undefined && existingHint !== defaultHintForCode('SESSION_NOT_FOUND')) {
    return undefined;
  }
  const selectors = deviceSelectorFlags(req.flags);
  if (selectors.length === 0) return undefined;
  const selectorText = selectors
    .map(({ flag, value }) => `--${flag} ${shellQuoteIfNeeded(value)}`)
    .join(' ');
  const hint = `Run: agent-device open <app> ${selectorText}, then retry this command.`;
  return hint.length <= 350 ? hint : undefined;
}

export function finalizeDaemonResponse(
  req: DaemonRequest,
  response: DaemonResponse,
  trackArtifact: TrackDownloadableArtifact,
): DaemonResponse {
  if (!response.ok) return finalizeFailureResponse(req, response);
  emitDiagnostic({ level: 'info', phase: 'request_success' });
  flushDiagnosticsToSessionFile();
  return {
    ok: true,
    data: registerDownloadableArtifacts(req, response.data, trackArtifact),
  };
}

function finalizeFailureResponse(
  req: DaemonRequest,
  response: DaemonFailureResponse,
): DaemonResponse {
  const details = getDiagnosticsMeta();
  emitDiagnostic({
    level: 'error',
    phase: 'request_failed',
    data: {
      code: response.error.code,
      message: response.error.message,
    },
  });
  const flushed = flushDiagnosticsToSessionFile({ force: true });
  // ADR 0012 decision 6, BLOCKER 2 (second follow-up): every handler-RETURNED
  // (as opposed to thrown) failure response is rebuilt here into a fresh
  // AppError before re-normalizing — this used to copy `hint`/`diagnosticId`/
  // `logPath` from the incoming `response.error` but NOT `retriable`/
  // `supportedOn`, so a handler that set them at the correct top-level
  // location (matching `DaemonError`'s wire contract) still lost them at
  // this reconstruction, regardless of how correctly the handler itself
  // built its response. Both are now carried through the same way, with the
  // same defensive `details` fallback `hint` already used (some cause
  // objects still carry them nested under `details` instead of top-level).
  const code = toAppErrorCode(response.error.code);
  const existingHint =
    response.error.hint ??
    (typeof response.error.details?.hint === 'string' ? response.error.details.hint : undefined);
  const hint = sessionSelectorOpenHint(req, code, existingHint) ?? existingHint;
  const normalizedError = normalizeError(
    new AppError(code, response.error.message, {
      ...(response.error.details ?? {}),
      hint,
      diagnosticId: response.error.diagnosticId,
      logPath: response.error.logPath,
      diagnosticsRecord: response.error.diagnosticsRecord,
      retriable:
        response.error.retriable ??
        (typeof response.error.details?.retriable === 'boolean'
          ? response.error.details.retriable
          : undefined),
      supportedOn:
        response.error.supportedOn ??
        (typeof response.error.details?.supportedOn === 'string'
          ? response.error.details.supportedOn
          : undefined),
    }),
    {
      diagnosticId: details.diagnosticId,
      logPath: flushed?.path,
      diagnosticsRecord: flushed?.ref,
    },
  );
  return { ok: false, error: normalizedError };
}

function registerDownloadableArtifacts(
  req: DaemonRequest,
  data: DaemonResponseData | undefined,
  trackArtifact: TrackDownloadableArtifact,
): DaemonResponseData | undefined {
  if (!data) return data;
  const register = (artifact: PendingArtifact): DaemonArtifact => {
    const artifactPath = artifact.path as string;
    const delivered = daemonDeliveredArtifact(artifact);
    return {
      field: artifact.field,
      // Omitted (not null/undefined-valued) when untyped, matching the
      // optional wire contract on DaemonArtifact.
      ...(artifact.artifactType !== undefined ? { artifactType: artifact.artifactType } : {}),
      artifactId: trackArtifact({
        artifactPath,
        tenantId: delivered
          ? delivered.tenantId
          : (captureOutputTenantId(data) ?? req.meta?.tenantId),
        artifactType: artifact.artifactType,
        fileName: artifact.fileName,
        ...(artifact.deleteAfterDownload === false ? { deleteAfterDownload: false } : {}),
        ...(isDeviceRotation(artifact.displayRotation)
          ? { displayRotation: artifact.displayRotation }
          : {}),
      }),
      fileName: artifact.fileName,
      localPath: artifact.localPath,
      scriptPublicationId: artifact.scriptPublicationId,
      scriptRevision: artifact.scriptRevision,
    };
  };
  if (captureOutputOwnership(data) === 'caller') {
    // Caller-owned capture output stays at the caller path; a daemon-delivered artifact still registers.
    if (!data.artifacts?.some(daemonDeliveredArtifact)) return data;
    return {
      ...data,
      artifacts: data.artifacts.map((item) =>
        daemonDeliveredArtifact(item) ? register(item) : item,
      ),
    };
  }
  const pendingArtifacts = collectPendingArtifacts(req, data);
  if (pendingArtifacts.length === 0) return data;
  return { ...data, artifacts: pendingArtifacts.map(register) };
}

function collectPendingArtifacts(req: DaemonRequest, data: DaemonResponseData): PendingArtifact[] {
  const ownership = captureOutputOwnership(data);
  const artifacts: PendingArtifact[] = Array.isArray(data.artifacts) ? [...data.artifacts] : [];
  const hasField = (field: string): boolean =>
    artifacts.some((artifact) => artifact?.field === field);
  if (!hasField('path')) {
    const screenshot = pendingScreenshotArtifact(req, data);
    if (screenshot) artifacts.push(screenshot);
  }
  if (!hasField('outPath')) {
    const performance = pendingPerformanceArtifact(req, data);
    if (performance) artifacts.push(performance);
  }
  return artifacts.filter((artifact): artifact is PendingArtifact =>
    Boolean(
      artifact &&
      typeof artifact.field === 'string' &&
      typeof artifact.path === 'string' &&
      (ownership === 'daemon' ||
        daemonDeliveredArtifact(artifact) !== undefined ||
        (req.internal?.publicNetworkOnly && !['record', 'perf', 'trace'].includes(req.command)) ||
        (typeof artifact.localPath === 'string' && artifact.localPath.length > 0) ||
        (artifact.field === 'fallbackScreenshotPath' && artifact.artifactType === 'screenshot')),
    ),
  );
}

function pendingScreenshotArtifact(
  req: DaemonRequest,
  data: DaemonResponseData,
): PendingArtifact | undefined {
  if (req.command !== 'screenshot' || typeof data.path !== 'string') return undefined;
  return {
    field: 'path',
    artifactType: 'screenshot',
    path: data.path,
    localPath: req.meta?.clientArtifactPaths?.path,
    fileName: path.basename(req.meta?.clientArtifactPaths?.path ?? data.path),
    ...(isDeviceRotation(data.displayRotation) ? { displayRotation: data.displayRotation } : {}),
  };
}

function pendingPerformanceArtifact(
  req: DaemonRequest,
  data: DaemonResponseData,
): PendingArtifact | undefined {
  if (captureOutputOwnership(data) !== 'daemon' || req.command !== 'perf') return undefined;
  const capture = isRecord(data.artifact) ? data.artifact : undefined;
  const artifactPath =
    typeof capture?.path === 'string' ? capture.path : performanceResponseOutputPath(req, data);
  if (typeof artifactPath !== 'string') return undefined;
  return {
    field: 'outPath',
    artifactType: 'performance',
    path: artifactPath,
    localPath:
      req.meta?.clientArtifactPaths?.outPath ??
      (typeof data.clientOutPath === 'string' ? data.clientOutPath : undefined),
    fileName: path.basename(artifactPath),
    ...(req.positionals?.[0]?.toLowerCase() === 'cpu' &&
    req.positionals?.[2]?.toLowerCase() === 'stop'
      ? { deleteAfterDownload: false }
      : {}),
  };
}

function performanceResponseOutputPath(req: DaemonRequest, data: DaemonResponseData): unknown {
  const [area, operation, action] = (req.positionals ?? []).map((value) => value.toLowerCase());
  if (action === 'report' || action === 'stop') return data.outPath;
  if (area === 'trace' && operation === 'stop') return data.outPath;
  return undefined;
}
