import { getRequestDeadlineMs } from '@agent-device/host-kit/request';
import { resolvePlannedOperations } from '../core/execution-plan.ts';
import type { ApplicationLifecycleExecution } from '@agent-device/contracts/application-lifecycle-runtime';
import { resolveRunnerLogicalLeaseContext } from '../core/lease-context.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';

/** Builds the request-scoped context consumed by an already-admitted lifecycle binding. */
export function applicationLifecycleExecutionFromRequest(
  req: DaemonRequest,
  logPath: string,
  traceLogPath?: string,
): ApplicationLifecycleExecution {
  return {
    requestDeadlineAtMs: getRequestDeadlineMs(req.meta?.requestId),
    requestId: req.meta?.requestId,
    logPath,
    traceLogPath,
    verbose: req.flags?.verbose,
    activity: req.flags?.activity,
    ...(req.flags?.voice === true ? { voice: true } : {}),
    launchConsole: req.flags?.launchConsole,
    launchArgs: req.flags?.launchArgs,
    clearAppState: req.flags?.clearAppState,
    iosXctestrunFile: req.flags?.iosXctestrunFile,
    iosXctestDerivedDataPath: req.flags?.iosXctestDerivedDataPath,
    iosXctestEnvDir: req.flags?.iosXctestEnvDir,
    runnerLeaseContext: resolveRunnerLogicalLeaseContext(req),
    plannedOperations: resolvePlannedOperations(req.internal?.executionPlan),
  };
}
