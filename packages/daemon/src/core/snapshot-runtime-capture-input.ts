import { resolveRunnerLogicalLeaseContext } from './lease-context.ts';
import type { CommandFlags } from '@agent-device/contracts/command';
import {
  SNAPSHOT_CAPTURE_OPTION_KEYS,
  snapshotOptionsFromFlags,
} from '@agent-device/kernel/snapshot';
import type {
  CaptureSnapshotInput,
  SnapshotRuntimeExecution,
} from '@agent-device/contracts/snapshot-runtime';
import { contextFromFlags, type DaemonCommandContext } from './context.ts';
import type { DaemonRequest } from './daemon-request.ts';
import type { SessionState } from './session-state.ts';

/**
 * The one place a daemon request becomes neutral capture intent. `snapshot` and `diff` build
 * theirs here; a repeated-capture consumer builds one per capture from its own effective flags
 * and scope. One builder is what stops those shapes drifting on which flag reaches the platform.
 */
export function buildRuntimeCaptureInput(
  params: Readonly<{
    flags: CommandFlags | undefined;
    logPath?: string;
    /** Already-resolved context for repeated captures whose effective flags were composed upstream. */
    context?: DaemonCommandContext;
    meta?: DaemonRequest['meta'];
    internal?: DaemonRequest['internal'];
    session: SessionState | undefined;
    snapshotScope: string | undefined;
    /**
     * Web rect captures request bounds explicitly. Lands here with the selector capture path,
     * its first consumer; `snapshot`/`diff` pass nothing and are unaffected.
     */
    includeRects?: boolean;
    /** Per-capture cancellation for polling consumers; see `CaptureSnapshotInput.signal`. */
    signal?: AbortSignal;
  }>,
): CaptureSnapshotInput {
  const { flags, logPath, meta, internal, session, snapshotScope } = params;
  const { appBundleId, trace, surface } = session ?? {};
  const context =
    params.context ??
    contextFromFlags(logPath ?? '', flags, appBundleId, trace?.outPath, meta?.requestId, meta);
  const runnerLeaseContext = internal?.admittedLease
    ? resolveRunnerLogicalLeaseContext({ meta, internal })
    : context.runnerLeaseContext;
  return {
    options: {
      appBundleId,
      ...snapshotOptionsFromFlags(flags, SNAPSHOT_CAPTURE_OPTION_KEYS),
      // The session-resolved scope wins over the raw flag.
      scope: snapshotScope,
      includeRects: params.includeRects,
      surface,
    },
    execution: runtimeExecutionFromContext({ ...context, runnerLeaseContext }),
    ...(params.signal === undefined ? {} : { signal: params.signal }),
  };
}

/**
 * Projects the runner execution metadata a platform operation needs out of a resolved command
 * context. Every request-bound operation — capture and element read alike — must forward the
 * SAME set: dropping a field silently strips request id, log/trace paths, XCUITest overrides, or
 * runner lease context, so the operation still answers but runs unconfigured and its diagnostics
 * land nowhere. One projection means a new field reaches every operation at once and cannot be
 * forgotten at one call site.
 */
export function runtimeExecutionFromContext(
  context: Readonly<{
    requestId?: string;
    verbose?: boolean;
    logPath?: string;
    traceLogPath?: string;
    iosXctestrunFile?: string;
    iosXctestDerivedDataPath?: string;
    iosXctestEnvDir?: string;
    runnerLeaseContext?: SnapshotRuntimeExecution['runnerLeaseContext'];
  }>,
): SnapshotRuntimeExecution {
  return {
    requestId: context.requestId,
    verbose: context.verbose,
    logPath: context.logPath,
    traceLogPath: context.traceLogPath,
    iosXctestrunFile: context.iosXctestrunFile,
    iosXctestDerivedDataPath: context.iosXctestDerivedDataPath,
    iosXctestEnvDir: context.iosXctestEnvDir,
    runnerLeaseContext: context.runnerLeaseContext,
  };
}
