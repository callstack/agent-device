import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaemonArtifact, DaemonResponse } from '@agent-device/kernel/contracts';
import { normalizeError } from '@agent-device/kernel/errors';
import { debugCrashesRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import type { DebugCrashesResult } from '@agent-device/contracts/observability';
import { requestCwd } from '../../../core/context.ts';
import { resolveCommandAndroidAvdSelection } from '../../../core/daemon-command-registry.ts';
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
import type { SessionObservabilityCommandInput } from './session-observability.ts';

export async function handleDebugCrashesCommand(
  params: SessionObservabilityCommandInput,
): Promise<DaemonResponse> {
  const {
    host,
    req,
    sessionName,
    sessionStore,
    platformServices,
    resolveSessionRef = resolveRequestSessionRef,
  } = params;

  try {
    const session = resolveSessionRef(req, sessionStore.lookup(sessionName))?.session;
    const flags = req.flags ?? {};
    const missingSelector = requireSessionOrExplicitSelector('debug crashes', session, flags);
    if (missingSelector) return missingSelector;

    const device = await resolveCommandDevice({
      session,
      req,
      env: host.env,
      platformServices,
      androidAvdSelection: resolveCommandAndroidAvdSelection(req.command),
    });

    const facts = await requireRuntimeFacts(params.inspectFacts)(device);
    const fact = facts.operations.pullDebugCrashes;
    if (!fact.available) {
      return unsupportedOperationResponse('debug crashes', fact);
    }
    const runtime = await requireRuntimeBinding(params.bindDevice)(device, debugCrashesRuntimeUse);

    const rawOut = flags.out?.trim();
    if (!rawOut) {
      const result = await runtime.operations.pullDebugCrashes({
        match: flags.match,
        limit: flags.limit,
      });
      return { ok: true, data: result };
    }

    const clientOutDir = req.meta?.clientArtifactPaths?.outDir;
    const isRemoteOut = Boolean(req.internal?.publicNetworkOnly || clientOutDir);
    if (!isRemoteOut) {
      const outDir = path.resolve(requestCwd(req, host), rawOut);
      const result = await runtime.operations.pullDebugCrashes({
        match: flags.match,
        limit: flags.limit,
        outDir,
      });
      return { ok: true, data: result };
    }

    return await pullRemoteDebugCrashes(req, runtime.operations.pullDebugCrashes, clientOutDir);
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function pullRemoteDebugCrashes(
  req: SessionObservabilityCommandInput['req'],
  pullDebugCrashes: (input: {
    match?: string;
    limit?: number;
    outDir?: string;
  }) => Promise<DebugCrashesResult>,
  clientOutDir: string | undefined,
): Promise<DaemonResponse> {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-debug-crashes-'));
  const reservations: Array<ReturnType<typeof reserveFileOutput>> = [];
  const artifacts: DaemonArtifact[] = [];
  const producer = {
    lifetimeId: req.meta?.requestId ?? crypto.randomUUID(),
    ...requestArtifactOwner(req),
  };

  try {
    const result = await pullDebugCrashes({
      match: req.flags?.match,
      limit: req.flags?.limit,
      outDir: stagingDir,
    });
    const reports = result.reports.map((report) => {
      if (!report.localPath) return report;
      const reservation = reserveFileOutput('crash-report', report.name, producer);
      reservations.push(reservation);
      moveFileSync(report.localPath, reservation.path);
      const clientPath = clientOutDir
        ? path.resolve(clientOutDir, ...report.relativePath.split('/'))
        : undefined;
      artifacts.push(
        reservation.commit({
          field: 'crashReport',
          fileName: report.relativePath,
          ...(clientPath ? { localPath: clientPath } : {}),
        }),
      );
      return clientPath
        ? { ...report, localPath: clientPath }
        : { ...report, localPath: undefined };
    });
    const noun = `crash report${result.pulledCount === 1 ? '' : 's'}`;
    return {
      ok: true,
      data: {
        ...result,
        ...(clientOutDir ? { outDir: clientOutDir } : { outDir: undefined }),
        reports,
        message: clientOutDir
          ? `Pulled ${result.pulledCount} ${noun} -> ${clientOutDir}`
          : `Pulled ${result.pulledCount} ${noun}`,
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
