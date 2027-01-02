import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { errorResponse } from '@agent-device/kernel/contracts';
import { readyAddMediaUse } from '@agent-device/contracts/app-deployment-runtime-plan';
import type { MediaCommandResult } from '@agent-device/contracts/command';
import { expandSessionPath } from '@agent-device/host-kit/session-paths';
import { isIosFamily } from '@agent-device/kernel/device';
import { requestCwd } from '../../core/context.ts';
import { recordSessionAction } from '../../core/session-action-recorder.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
  type RuntimeCommandHandlerParams,
  unavailableRuntimeOperationResponse,
} from '../../core/session-runtime-admission.ts';
import type { SessionRef } from '../../core/session-state.ts';
import {
  cleanupUploadedArtifact,
  prepareUploadedArtifact,
} from '../../resources/artifact-tracking.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
} from '../../resources/session-device-resolution.ts';
import { readyDeviceForDispatch } from './session-app-deployment.ts';

export async function handleMediaCommand(
  params: RuntimeCommandHandlerParams,
): Promise<DaemonResponse> {
  const { req, sessionName, sessionStore } = params;
  const ref = sessionStore.lookup(sessionName);
  const guard = requireSessionOrExplicitSelector('media', ref?.session, req.flags);
  if (guard) return guard;
  const [action, mediaPath, ...extra] = req.positionals ?? [];
  if (action !== 'add' || !mediaPath?.trim() || extra.length > 0) {
    return errorResponse('INVALID_ARGS', 'media requires: media add <path>');
  }
  const uploadedArtifactId = req.meta?.uploadedArtifactId;
  if (!uploadedArtifactId) {
    return await addMedia(params, ref, expandSessionPath(mediaPath, requestCwd(req, params.host)));
  }
  // Acquire before the cleanup scope: a rejected foreign upload ID must not delete that upload.
  const uploadedPath = prepareUploadedArtifact(uploadedArtifactId, req.meta?.tenantId);
  try {
    return await addMedia(params, ref, uploadedPath);
  } finally {
    cleanupUploadedArtifact(uploadedArtifactId);
  }
}

async function addMedia(
  params: RuntimeCommandHandlerParams,
  ref: SessionRef | undefined,
  path: string,
): Promise<DaemonResponse> {
  const { req, sessionStore } = params;
  const { requireMediaFile } = await import('@agent-device/capture-kit/media-file');
  const media = await requireMediaFile(path);
  const device = await resolveCommandDevice({
    session: ref?.session,
    req,
    env: sessionStore.host.env,
    platformServices: params.platformServices,
  });
  const facts = await requireRuntimeFacts(params.inspectFacts)(device);
  const unsupported =
    unavailableRuntimeOperationResponse('media', facts.operations.addMedia) ??
    unavailableRuntimeOperationResponse('media', facts.operations.ensureReady);
  if (unsupported) return unsupported;

  const runtime = await requireRuntimeBinding(params.bindDevice)(device, readyAddMediaUse);
  await readyDeviceForDispatch(params, ref, runtime.operations.ensureReady);
  const { fileName } = await runtime.operations.addMedia({ path, ...media });
  const data: MediaCommandResult = {
    action: 'add',
    platform: isIosFamily(device) ? 'ios' : 'android',
    fileName,
    message: `Added ${media.kind} to the gallery: ${fileName}`,
  };
  recordSessionAction(sessionStore, ref, req, 'media', data);
  return { ok: true, data };
}
