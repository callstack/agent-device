import { voiceOverRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { contextFromFlags } from '../core/context.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import { createPlatformRequestScope } from '../core/platform-request-scope.ts';
import { admitRuntimeUse, type RuntimeAdmissionBindings } from '../core/runtime-admission.ts';
import type { SessionState } from '../core/session-state.ts';
import { runtimeExecutionFromContext } from '../core/snapshot-runtime-capture-input.ts';

export async function prepareVoiceOver(
  params: RuntimeAdmissionBindings & {
    session: SessionState;
    device: DeviceInfo;
    req: DaemonRequest;
    logPath: string;
  },
) {
  const { device, req, logPath, session, inspectFacts, bindDevice, platformServices } = params;
  if (req.positionals?.length) {
    throw new AppError('INVALID_ARGS', 'voiceover takes no arguments.');
  }
  const admissionParams = {
    command: 'voiceover',
    device,
    inspectFacts,
    bindDevice,
    platformServices,
    readinessScope: createPlatformRequestScope(req),
  };
  const context = contextFromFlags(
    logPath,
    req.flags,
    session.appBundleId,
    session.trace?.outPath,
    req.meta?.requestId,
    req.meta,
  );
  const target = {
    options: { appBundleId: session.appBundleId },
    execution: runtimeExecutionFromContext(context),
  };
  const admission = await admitRuntimeUse({ ...admissionParams, use: voiceOverRuntimeUse });
  if (admission.type === 'response') return { ok: false as const, response: admission.response };
  return {
    ok: true as const,
    execute: () => admission.runtime.operations.voiceOver(target),
  };
}
