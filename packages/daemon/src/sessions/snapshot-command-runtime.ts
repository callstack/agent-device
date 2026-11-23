import type { DaemonResponse, DaemonResponseData } from '@agent-device/kernel/contracts';
import {
  type AccessibilityAuditRuntimeOperations,
  copySnapshotClickabilityEvidence,
  snapshotCaptureAnnotationsFrom,
  summarizeSnapshotDiagnostics,
  type SnapshotDiffSummary,
} from '@agent-device/contracts/capture';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { publicPlatformString } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { AgentDeviceBackend, BackendSnapshotResult } from '@agent-device/contracts/backend';
import type { CommandSessionRecord } from '@agent-device/contracts/runtime-contract';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import { getRequestSignal } from '@agent-device/host-kit/request';
import { maybeBuildAndroidSnapshotTimeoutFailure } from '../execution/android-snapshot-timeout-evidence.ts';
import { captureSnapshot } from '../core/snapshot-capture.ts';
import { createSnapshotSession, withSessionlessRunnerCleanup } from '../core/snapshot-session.ts';
import { resolveSessionScope } from './session-routing.ts';
import { activateCompleteRefFrame } from '../core/ref-frame.ts';
import {
  applyRecoveredWarningLatch,
  type CapturedSnapshotQuality,
} from './snapshot-quality-latch.ts';
import { createDaemonRuntimePolicy } from '../execution/runtime-policy.ts';
import { createDaemonRuntimeSessionStore } from '../core/runtime-session.ts';
import { isInteractiveObservation } from '../core/session-action-recorder.ts';
import { setCommandSnapshot } from '../execution/session-snapshot.ts';
import {
  assertSessionAuthorityActive,
  SessionCoordinator,
  SessionStore,
} from '../core/session-store.ts';
import {
  resolveBoundSnapshotCaptureRuntime,
  type SnapshotRuntimeRouteParams,
} from '../core/snapshot-runtime-binding.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionRef, SessionState } from '../core/session-state.ts';

type SnapshotCaptureOptions = Pick<NonNullable<CaptureSnapshotInput['options']>, 'includeRects'>;

export type SnapshotRuntimeRecord =
  | { kind: 'snapshot'; nodeCount: number; truncated: boolean | undefined }
  | {
      kind: 'diff';
      mode: 'snapshot';
      baselineInitialized: boolean;
      summary: SnapshotDiffSummary;
    };

type SnapshotRuntimeCommandParams = SnapshotRuntimeRouteParams & {
  command: 'snapshot' | 'diff' | 'audit';
  execute(params: {
    runtime: Awaited<ReturnType<typeof createSnapshotRuntime>>['runtime'];
    sessionName: string;
    req: DaemonRequest;
    device: SessionState['device'];
    snapshotScope: string | undefined;
    /** The admitted owner serves `keyboardEnter` (the snapshot use's conditional operation). */
    keyboardEnterServed: boolean;
    /** The admitted owner serves `keyboardDismiss` (the snapshot use's conditional operation). */
    keyboardDismissServed: boolean;
    getSession(): SessionState | undefined;
  }): Promise<{ data: DaemonResponseData; record?: SnapshotRuntimeRecord }>;
};

/** Shared snapshot/diff command construction after one request-bound capture has been admitted. */
export async function dispatchSnapshotRuntimeCommand(
  params: SnapshotRuntimeCommandParams,
): Promise<DaemonResponse> {
  const capture = await resolveBoundSnapshotCaptureRuntime(params, params.command);
  if (!capture.ok) return capture.response;
  const { ref, session, device, snapshotScope } = capture;
  return await withSessionlessRunnerCleanup(
    session,
    device,
    async () => {
      const { req, logPath, sessionStore } = params;
      const sessionName = ref?.address ?? params.sessionName;
      const capturedQuality: CapturedSnapshotQuality = {};
      const { runtime, sessions } = await createSnapshotRuntime({
        createCommandSurface: params.createCommandSurface,
        req,
        sessionName,
        logPath,
        sessionStore,
        ref,
        session,
        device,
        snapshotScope,
        capturedQuality,
        captureSnapshotData: (options) => capture.captureSnapshot(options),
        accessibilityAudit: capture.accessibilityAudit,
      });
      const getSession = () => {
        const currentRef = sessions.getRef();
        return currentRef ? sessionStore.requireCurrent(currentRef) : undefined;
      };
      let result: Awaited<ReturnType<SnapshotRuntimeCommandParams['execute']>>;
      try {
        result = await params.execute({
          runtime,
          sessionName,
          req,
          device,
          snapshotScope,
          keyboardEnterServed: capture.keyboardEnterServed === true,
          keyboardDismissServed: capture.keyboardDismissServed === true,
          getSession,
        });
      } catch (error) {
        const timeoutResponse = await maybeBuildAndroidSnapshotTimeoutFailure({
          error,
          command: params.command,
          logPath,
          session,
          device,
          inspectFacts: params.inspectFacts,
          platformServices: params.platformServices,
          bindDevice: params.bindDevice,
        });
        if (!timeoutResponse) throw error;
        return timeoutResponse;
      }
      const current = getSession();
      assertSessionAuthorityActive(req);
      if (result.record) {
        recordSnapshotRuntimeAction({
          req,
          sessionName,
          sessionStore,
          ref: sessions.getRef(),
          result: result.record,
        });
      }
      const data = applyRecoveredWarningLatch({
        session: current,
        data: result.data,
        verdict: capturedQuality.value,
        internalObservation: req.internal?.observationOnly === true,
      });
      return {
        ok: true,
        data: copySnapshotClickabilityEvidence(result.data, data),
      };
    },
    params.platformResourceCleanup,
  );
}

async function createSnapshotRuntime(params: {
  createCommandSurface: CreateDaemonCommandSurface;
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  ref: SessionRef | undefined;
  session: SessionState | undefined;
  device: SessionState['device'];
  snapshotScope: string | undefined;
  capturedQuality: CapturedSnapshotQuality;
  captureSnapshotData: (options?: SnapshotCaptureOptions) => Promise<SnapshotResult>;
  accessibilityAudit?: AccessibilityAuditRuntimeOperations['accessibilityAudit'];
}) {
  const { req, sessionName, logPath, sessionStore, session, device, snapshotScope } = params;
  const slot =
    params.ref || req.internal?.snapshotObservation
      ? undefined
      : new SessionCoordinator(sessionStore).reserve(req, sessionName);
  const sessions = createDaemonRuntimeSessionStore({
    sessionName,
    sessionStore,
    ref: params.ref,
    recordOptions: { includeSnapshot: true },
    setRecord: (record, current, ref) => {
      if (req.internal?.snapshotObservation) return;
      if (!ref) slot!.assertPublishable();
      assertSessionAuthorityActive(req);
      const snapshotRecord = assertSnapshotSessionRecord(record);
      const keepCurrentSnapshot = shouldKeepCurrentSnapshot(
        current,
        snapshotRecord,
        isRefScopedSnapshot(req),
      );
      const snapshot = keepCurrentSnapshot ? current.snapshot : snapshotRecord.snapshot;
      const nextSession: SessionState = ref
        ? sessionStore.update(ref, {})
        : createSnapshotSession({
            sessionName,
            sessionScope: resolveSessionScope(req),
            device,
            snapshot,
            appBundleId: record.appBundleId,
          });
      nextSession.appName = record.appName ?? current?.appName;
      setCommandSnapshot(nextSession, {
        snapshot,
        scopeSource: resolveNextSnapshotScopeSource({
          current,
          keepCurrentSnapshot,
          refScopedSnapshot: isRefScopedSnapshot(req),
        }),
        keptCurrentSnapshot: keepCurrentSnapshot,
        previousGeneration: current?.snapshotGeneration,
      });
      reactivateCompleteFrameIfIssuing(
        nextSession,
        keepCurrentSnapshot,
        issuesCompleteRefFrame(req),
      );
      return ref ?? slot!.publish(nextSession).current()!;
    },
  });
  const runtime = await params.createCommandSurface({
    backend: createDaemonSnapshotBackend({
      req,
      logPath,
      session,
      device,
      snapshotScope,
      capturedQuality: params.capturedQuality,
      assertCurrent: () => {
        if (params.ref) sessionStore.requireCurrent(params.ref);
        assertSessionAuthorityActive(req);
      },
      captureSnapshotData: params.captureSnapshotData,
      accessibilityAudit: params.accessibilityAudit,
    }),
    ...createDaemonRuntimePolicy('snapshot'),
    signal: getRequestSignal(req.meta?.requestId),
    sessions,
  });
  return { runtime, sessions };
}

function isRefScopedSnapshot(req: DaemonRequest): boolean {
  return req.flags?.snapshotScope?.trim().startsWith('@') === true;
}

function shouldKeepCurrentSnapshot(
  current: SessionState | undefined,
  record: CommandSessionRecord,
  refScopedSnapshot: boolean,
): current is SessionState & { snapshot: NonNullable<SessionState['snapshot']> } {
  return (
    refScopedSnapshot && record.snapshot?.nodes.length === 0 && current?.snapshot !== undefined
  );
}

// ADR 0014: only a snapshot command hands the client the complete ref namespace.
function issuesCompleteRefFrame(req: DaemonRequest): boolean {
  return req.command === 'snapshot' && req.internal?.observationOnly !== true;
}

function reactivateCompleteFrameIfIssuing(
  session: SessionState,
  keepCurrentSnapshot: boolean,
  issuesRefsToClient: boolean,
): void {
  if (!keepCurrentSnapshot && issuesRefsToClient) activateCompleteRefFrame(session);
}

function resolveNextSnapshotScopeSource(params: {
  current: SessionState | undefined;
  keepCurrentSnapshot: boolean;
  refScopedSnapshot: boolean;
}): SessionState['snapshotScopeSource'] {
  const { current, keepCurrentSnapshot, refScopedSnapshot } = params;
  if (!refScopedSnapshot) return undefined;
  if (keepCurrentSnapshot) return current?.snapshotScopeSource;
  return current?.snapshotScopeSource ?? current?.snapshot;
}

function createDaemonSnapshotBackend(params: {
  req: DaemonRequest;
  logPath: string;
  session: SessionState | undefined;
  device: SessionState['device'];
  snapshotScope: string | undefined;
  capturedQuality: CapturedSnapshotQuality;
  assertCurrent: () => void;
  captureSnapshotData: (options?: SnapshotCaptureOptions) => Promise<SnapshotResult>;
  accessibilityAudit?: AccessibilityAuditRuntimeOperations['accessibilityAudit'];
}): AgentDeviceBackend {
  const { req, logPath, session, device, snapshotScope } = params;
  const accessibilityAudit = params.accessibilityAudit;
  return {
    platform: publicPlatformString(device),
    ...(accessibilityAudit
      ? {
          accessibilityAudit: async (context) =>
            await accessibilityAudit({
              ...context,
              requestId: req.meta?.requestId,
              logPath,
            }),
        }
      : {}),
    captureSnapshot: async (context, options): Promise<BackendSnapshotResult> => {
      const capture = await captureSnapshot({
        device,
        session,
        flags: req.flags,
        logPath,
        snapshotScope,
        signal: context.signal,
        assertCurrent: params.assertCurrent,
        captureData: () =>
          params.captureSnapshotData(
            options?.includeRects === undefined
              ? undefined
              : { includeRects: options.includeRects },
          ),
      });
      const annotations = snapshotCaptureAnnotationsFrom(capture);
      params.capturedQuality.value = annotations.quality;
      const snapshotDiagnostics = summarizeSnapshotDiagnostics(session);
      return {
        snapshot: capture.snapshot,
        ...annotations,
        ...(snapshotDiagnostics ? { snapshotDiagnostics } : {}),
        appName: session?.appBundleId ? (session.appName ?? session.appBundleId) : undefined,
        appBundleId: session?.appBundleId,
      };
    },
  };
}

function recordSnapshotRuntimeAction(params: {
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  ref: SessionRef | undefined;
  result: SnapshotRuntimeRecord;
}): void {
  if (!params.ref) return;
  params.sessionStore.recordAction(params.ref, {
    command: params.req.command,
    positionals: params.req.positionals ?? [],
    flags: params.req.flags ?? {},
    result: toRecordedSnapshotRuntimeResult(params.result),
    interactiveObservation: isInteractiveObservation(params.req),
  });
}

function assertSnapshotSessionRecord(
  record: CommandSessionRecord,
): CommandSessionRecord & { snapshot: NonNullable<CommandSessionRecord['snapshot']> } {
  if (!record.snapshot) {
    throw new AppError('UNKNOWN', 'snapshot runtime did not produce session state');
  }
  return record as CommandSessionRecord & {
    snapshot: NonNullable<CommandSessionRecord['snapshot']>;
  };
}

function toRecordedSnapshotRuntimeResult(record: SnapshotRuntimeRecord): Record<string, unknown> {
  if (record.kind === 'snapshot') {
    return { nodeCount: record.nodeCount, truncated: record.truncated };
  }
  return {
    mode: record.mode,
    baselineInitialized: record.baselineInitialized,
    summary: record.summary,
  };
}
