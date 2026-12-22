import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  errorResponse,
  type DaemonArtifact,
  type DaemonResponse,
} from '@agent-device/kernel/contracts';
import { normalizeError } from '@agent-device/kernel/errors';
import { debugCrashesRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import { summarizeDebugCrashPull } from '@agent-device/contracts/debug-crash-summary';
import type {
  DebugCrashesResult,
  PullDebugCrashesRuntimeInput,
} from '@agent-device/contracts/observability';
import { getRequestDeadlineMs } from '@agent-device/host-kit/request';
import { requestCwd } from '../../../core/context.ts';
import { resolveCommandAndroidAvdSelection } from '../../../core/daemon-command-registry.ts';
import { allowsHostDevice } from '../../../core/daemon-policy.ts';
import { hasExplicitDeviceSelector } from '../../../core/device/device-selector-intent.ts';
import { listSessionSelectorConflicts } from '../../../core/session-selector.ts';
import { unsupportedOperationResponse } from '../../../core/runtime-admission.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
} from '../../../core/session-runtime-admission.ts';
import {
  requestArtifactOwner,
  reserveFileOutput,
  settleCommittedFileOutputs,
} from '../../../resources/artifact-tracking.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
} from '../../../resources/session-device-resolution.ts';
import { resolveRequestSessionRef } from '../../request-admission.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import type { SessionObservabilityCommandInput } from './session-observability.ts';

export async function handleDebugCrashesCommand(
  params: SessionObservabilityCommandInput,
  sessionRef: SessionRef | undefined,
): Promise<DaemonResponse> {
  const { host, req, resolveSessionRef = resolveRequestSessionRef } = params;

  try {
    const resolved = await resolveDebugCrashesTarget(params, resolveSessionRef, sessionRef);
    if ('response' in resolved) return resolved.response;
    const { device, isRemote } = resolved;

    const facts = await requireRuntimeFacts(params.inspectFacts)(device);
    const fact = facts.operations.pullDebugCrashes;
    if (!fact.available) {
      return unsupportedOperationResponse('debug crashes', fact);
    }
    const runtime = await requireRuntimeBinding(params.bindDevice)(device, debugCrashesRuntimeUse);
    return await executeDebugCrashesPull(host, req, runtime.operations.pullDebugCrashes, isRemote);
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function resolveDebugCrashesTarget(
  params: SessionObservabilityCommandInput,
  resolveSessionRef: NonNullable<SessionObservabilityCommandInput['resolveSessionRef']>,
  sessionRef: SessionRef | undefined,
): Promise<
  | { response: DaemonResponse }
  | {
      device: NonNullable<SessionRef>['session']['device'];
      isRemote: boolean;
    }
> {
  const { host, req, sessionName, platformServices } = params;
  const session = resolveSessionRef(req, sessionRef)?.session;
  const flags = req.flags ?? {};
  const isRemote = !allowsHostDevice(req);
  if (isRemote) {
    const refusal = checkRemoteDebugCrashesSession(sessionName, session, flags);
    if (refusal) return { response: refusal };
    return { device: session!.device, isRemote: true };
  }
  const missingSelector = requireSessionOrExplicitSelector('debug crashes', session, flags);
  if (missingSelector) return { response: missingSelector };
  const device = await resolveCommandDevice({
    session,
    req,
    env: host.env,
    platformServices,
    androidAvdSelection: resolveCommandAndroidAvdSelection(req.command),
  });
  return { device, isRemote: false };
}

function checkRemoteDebugCrashesSession(
  sessionName: string,
  session:
    | NonNullable<ReturnType<SessionObservabilityCommandInput['sessionStore']['lookup']>>['session']
    | undefined,
  flags: NonNullable<SessionObservabilityCommandInput['req']['flags']>,
): DaemonResponse | null {
  if (!session) {
    return errorResponse('SESSION_NOT_FOUND', 'debug crashes requires an active session');
  }
  if (!hasExplicitDeviceSelector(flags)) return null;
  const conflicts = listSessionSelectorConflicts(session, flags);
  if (conflicts.length === 0) return null;
  return errorResponse(
    'INVALID_ARGS',
    `Session "${sessionName}" is bound to ${session.device.id}, which conflicts with requested selector(s): ${conflicts.map((conflict) => conflict.key).join(', ')}.`,
  );
}

type PullDebugCrashes = (input: PullDebugCrashesRuntimeInput) => Promise<DebugCrashesResult>;

async function executeDebugCrashesPull(
  host: SessionObservabilityCommandInput['host'],
  req: SessionObservabilityCommandInput['req'],
  pullDebugCrashes: PullDebugCrashes,
  isRemote: boolean,
): Promise<DaemonResponse> {
  const flags = req.flags ?? {};
  const input = {
    match: flags.match,
    limit: flags.limit,
    deadlineAtMs: getRequestDeadlineMs(req.meta?.requestId),
  };
  const clientOutDir = req.meta?.clientArtifactPaths?.outDir?.trim() || undefined;
  const rawOut = flags.out?.trim();
  if (!clientOutDir && !rawOut) {
    const result = await pullDebugCrashes(input);
    return { ok: true, data: result };
  }
  if (clientOutDir) {
    return await pullRemoteDebugCrashes(req, input, pullDebugCrashes);
  }
  if (isRemote) {
    return errorResponse(
      'INVALID_ARGS',
      'debug crashes --out cannot deliver staged files without an HTTP artifact endpoint or an unscoped local Unix socket.',
      undefined,
      {
        hint: 'Use an unscoped local Unix socket (shorter --state-dir, without runId/lease) or connect over HTTP with artifact downloads enabled.',
      },
    );
  }
  const outDir = path.resolve(requestCwd(req, host), rawOut!);
  const result = await pullDebugCrashes({ ...input, outDir });
  return { ok: true, data: result };
}

async function pullRemoteDebugCrashes(
  req: SessionObservabilityCommandInput['req'],
  input: PullDebugCrashesRuntimeInput,
  pullDebugCrashes: PullDebugCrashes,
): Promise<DaemonResponse> {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-debug-crashes-'));
  const reservations: Array<ReturnType<typeof reserveFileOutput>> = [];
  const artifacts: DaemonArtifact[] = [];
  const producer = {
    lifetimeId: req.meta?.requestId ?? crypto.randomUUID(),
    ...requestArtifactOwner(req),
  };

  try {
    const result = await pullDebugCrashes({ ...input, outDir: stagingDir });
    const reports = result.reports.map((report) => {
      if (report.outcome !== 'pulled') return report;
      const reservation = reserveFileOutput('crash-report', report.name, producer);
      reservations.push(reservation);
      moveFileSync(report.localPath, reservation.path);
      artifacts.push(
        reservation.commit({
          field: 'crashReport',
          fileName: report.relativePath,
        }),
      );
      const { localPath: _localPath, ...remoteReport } = report;
      return remoteReport;
    });
    const { outDir: _stagingOutDir, ...remoteResult } = result;
    return {
      ok: true,
      data: {
        ...remoteResult,
        reports,
        ...summarizeDebugCrashPull(reports),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      },
    };
  } catch (error) {
    for (const reservation of reservations) reservation.discard();
    settleCommittedFileOutputs(artifacts, false);
    throw error;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function moveFileSync(sourcePath: string, destinationPath: string): void {
  try {
    fs.renameSync(sourcePath, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(sourcePath, destinationPath);
    fs.unlinkSync(sourcePath);
  }
}
