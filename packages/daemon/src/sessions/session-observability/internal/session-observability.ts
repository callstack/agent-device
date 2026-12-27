import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { resolveAppLogRedactionPatterns } from '@agent-device/capture-kit/app-log-files';
import { readAppLogEndCursor, readAppLogPage } from '@agent-device/capture-kit/app-log-read';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import type { LogBackend } from '@agent-device/contracts/observability';
import type {
  AppLogFailure,
  AppLogRuntimeOperations,
} from '@agent-device/contracts/app-log-runtime';
import {
  type LogsRuntimePlan,
  appLogAdmissionUse,
  resolveLogsRuntimePlan,
} from '@agent-device/contracts/logs-runtime-plan';
import type { RuntimeOwnerRef } from '@agent-device/contracts/platform-runtime';
import { uniqueStrings } from '@agent-device/kernel/collections';
import { AppError, DURABLE_RESOURCE_REASONS, normalizeError } from '@agent-device/kernel/errors';
import { appendAppLogMarker, getAppLogPathMetadata } from '../../../resources/app-log.ts';
import type { AppLogAdmissionLedger } from '../../../resources/app-log-admission-ledger.ts';
import { type AudioProbeAdmissionLedger } from '@agent-device/capture-kit/audio-probe-admission-ledger';
import { type PerfCaptureAdmissionLedger } from '@agent-device/capture-kit/perf-capture-admission-ledger';
import {
  adoptStartedSessionAppLog,
  bindSessionAppLog,
  clearStoppedSessionAppLog,
  finishSessionAppLog,
  inspectSessionAppLog,
  recordSessionAppLogFailure,
  type AppLogSessionSnapshot,
} from '../../../resources/app-log-session-resource.ts';
import { createNextAppLogFence } from '../../../resources/app-log-start-preflight.ts';
import type {
  BindDeviceRuntime,
  BindExactDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { SessionStore } from '../../../core/session-store.ts';
import {
  RUNTIME_GATEWAY_REASONS,
  unsupportedOperationResponse,
} from '../../../core/runtime-admission.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import { handleAudioCommand } from './session-audio.ts';
import { handleDebugCrashesCommand } from './session-debug-crashes.ts';
import { handlePerfRuntimeCommand } from './session-perf-runtime.ts';
import { handleNetworkCommand } from './session-network.ts';
import type { ResolveRequestSessionRef } from '../../request-admission.ts';
import {
  type DaemonFailureResponse,
  errorResponse,
  type DaemonResponse,
} from '@agent-device/kernel/contracts';

export type SessionObservabilityCommandInput = {
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  resolveSessionRef?: ResolveRequestSessionRef;
  bindDevice?: BindDeviceRuntime;
  bindExactDevice?: BindExactDeviceRuntime;
  requestScope?: PlatformRequestScope;
  platformServices: DaemonPlatformServices;
  inspectFacts?: InspectDeviceRuntimeFacts;
  appLogAdmissionLedger?: AppLogAdmissionLedger;
  audioProbeAdmissionLedger?: AudioProbeAdmissionLedger;
  perfCaptureAdmissionLedger?: PerfCaptureAdmissionLedger;
  throwIfCanceled?: () => void;
};
type ObservabilityInput = SessionObservabilityCommandInput;
type LogsHandlerParams = Omit<ObservabilityInput, 'bindDevice' | 'appLogAdmissionLedger'> & {
  session: SessionState;
  ref: SessionRef;
  bindDevice: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
  appLogAdmissionLedger: AppLogAdmissionLedger;
};
type ExecutableLogsRuntimePlan =
  | Extract<LogsRuntimePlan, { requiresAppSession: false }>
  | (Extract<LogsRuntimePlan, { requiresAppSession: true }> & { appBundleId: string });
type SessionLogStatus = AppLogSessionSnapshot & { backend: LogBackend; notes?: string[] };

function resolveSessionLogStatus(
  session: SessionState,
  fallbackBackend: LogBackend,
): SessionLogStatus {
  const snapshot = inspectSessionAppLog(session);
  return {
    ...snapshot,
    backend: snapshot.backend ?? fallbackBackend,
    notes:
      snapshot.state === 'failed' && session.appLogFailure
        ? [buildAppLogFailureNote(session.appLogFailure)]
        : snapshot.state === 'failed' && snapshot.failureMessage
          ? [snapshot.failureMessage]
          : buildAppLogStateNotes(snapshot.state),
  };
}

function buildAppLogFailureNote(failure: AppLogFailure): string {
  return failure.hint ? `${failure.message} ${failure.hint}` : failure.message;
}
function buildAppLogStateNotes(state: SessionLogStatus['state']): string[] | undefined {
  return state === 'failed'
    ? ['The app log stream process exited with an error. Run logs doctor for backend diagnostics.']
    : state === 'ended'
      ? [
          'The app log stream process ended. Run logs clear --restart before the next capture window.',
        ]
      : undefined;
}

function mergeLogDoctorNotes(
  doctorNotes: readonly string[],
  status: Pick<SessionLogStatus, 'notes'>,
): string[] {
  return uniqueStrings([...doctorNotes, ...(status.notes ?? [])]);
}

export async function handleSessionObservabilityCommands(
  params: SessionObservabilityCommandInput,
): Promise<DaemonResponse | null> {
  const { req } = params;

  if (req.command === 'perf') {
    return await handlePerfRuntimeCommand({
      ...params,
      throwIfCanceled: params.throwIfCanceled ?? (() => {}),
    });
  }
  if (req.command === 'events') {
    return await handleEventsCommand(req);
  }
  if (req.command === 'network') {
    return await handleNetworkCommand(params);
  }
  if (req.command === 'audio') {
    return await handleAudioCommand(requireAudioSeams(params));
  }
  if (req.command === 'logs' || req.command === 'debug_crashes') {
    const ref = params.sessionStore.lookup(params.sessionName);
    return req.command === 'logs'
      ? handleLogsCommand(params, ref)
      : await handleDebugCrashesCommand(params, ref);
  }

  return null;
}

async function handleEventsCommand(req: DaemonRequest): Promise<DaemonResponse> {
  const read = req.internal?.readSessionEvents;
  if (!read) return errorResponse('SESSION_NOT_FOUND', 'events requires an active session');
  try {
    return {
      ok: true,
      data: await read({
        limit: req.positionals?.[0],
        cursor: req.positionals?.[1],
      }),
    };
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

async function handleLogsCommand(
  params: ObservabilityInput,
  ref: SessionRef | undefined,
): Promise<DaemonResponse> {
  const { req, sessionStore } = params;
  if (!ref) {
    return errorResponse('SESSION_NOT_FOUND', 'logs requires an active session');
  }
  try {
    const session = sessionStore.requireCurrent(ref);
    // An invalid rule refuses the actions that stream, restart, or mark before the first
    // binding that can query the device or change log state, as the network handler's
    // admission does. The action reads as the plan will read it; an unsupported device
    // still answers first, because its admission fact precedes the plan.
    const action = (req.positionals?.[0] ?? 'path').toLowerCase();
    if (
      action === 'start' ||
      action === 'mark' ||
      (action === 'clear' && Boolean(req.flags?.restart))
    ) {
      resolveAppLogRedactionPatterns(params.host.env);
    }
    const logsParams = requireLogsHandlerParams({ ...params, session, ref });
    const admission = await logsParams.bindDevice(session.device, appLogAdmissionUse);
    const inspectFact = admission.facts.appLogInspect;
    if (!inspectFact.available) {
      return unsupportedOperationResponse('logs', inspectFact);
    }
    const plan = resolveLogsRuntimePlan({
      action: req.positionals?.[0],
      restart: Boolean(req.flags?.restart),
      marker: req.positionals?.slice(1).join(' '),
      limit: req.positionals?.[1],
      cursor: req.positionals?.[2],
    });
    const executablePlan = requireLogsPlanSession(plan, session);
    if ('ok' in executablePlan) return executablePlan;
    return await executeLogsRuntimePlan(logsParams, executablePlan);
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

async function executeLogsRuntimePlan(
  params: LogsHandlerParams,
  plan: ExecutableLogsRuntimePlan,
): Promise<DaemonResponse> {
  switch (plan.kind) {
    case 'path': {
      const runtime = await params.bindDevice(params.session.device, plan.use);
      const inspection = await runtime.operations.appLogInspect();
      return handleLogsPath(params, inspection.backend);
    }
    case 'doctor': {
      const runtime = await params.bindDevice(params.session.device, plan.use);
      const doctor = await runtime.operations.appLogDoctor({
        appBundleId: params.session.appBundleId,
      });
      return handleLogsDoctor(params, doctor);
    }
    case 'start':
    case 'clear-restart':
      return await executeLogsStartCapablePlan(params, plan);
    case 'stop':
      await params.bindDevice(params.session.device, plan.use);
      return await handleLogsStop(params);
    case 'mark':
      await params.bindDevice(params.session.device, plan.use);
      return handleLogsMark(plan.marker, params.ref, params.sessionStore, params.host.env);
    case 'read': {
      const runtime = await params.bindDevice(params.session.device, plan.use);
      const inspection = await runtime.operations.appLogInspect();
      return handleLogsRead(params, plan, inspection.backend);
    }
    case 'clear':
      await params.bindDevice(params.session.device, plan.use);
      return handleLogsClear(params);
  }
}

async function executeLogsStartCapablePlan(
  params: LogsHandlerParams,
  plan: Extract<ExecutableLogsRuntimePlan, { kind: 'start' | 'clear-restart' }>,
): Promise<DaemonResponse> {
  const runtime = await params.bindDevice(params.session.device, plan.use);
  return plan.kind === 'start'
    ? await handleLogsStart(params, plan.appBundleId, runtime.owner, runtime.operations.appLogStart)
    : await handleLogsClearRestart(
        params,
        plan.appBundleId,
        runtime.owner,
        runtime.operations.appLogStart,
      );
}

function requireLogsPlanSession(
  plan: LogsRuntimePlan,
  session: SessionState,
): ExecutableLogsRuntimePlan | DaemonFailureResponse {
  if (!plan.requiresAppSession) return plan;
  if (session.appBundleId) return Object.freeze({ ...plan, appBundleId: session.appBundleId });
  return errorResponse(
    'INVALID_ARGS',
    `logs ${plan.kind === 'start' ? 'start' : 'clear --restart'} requires an app session; run open <app> first`,
  );
}

function handleLogsPath(params: LogsHandlerParams, backend: LogBackend): DaemonResponse {
  const { session, ref, sessionStore } = params;
  const logPath = sessionStore.resolveAppLogPath(ref);
  const metadata = getAppLogPathMetadata(logPath);
  const status = resolveSessionLogStatus(session, backend);
  return {
    ok: true,
    data: {
      path: logPath,
      active: status.active,
      state: status.state,
      backend: status.backend,
      sizeBytes: metadata.sizeBytes,
      modifiedAt: metadata.modifiedAt,
      startedAt: status.startedAt ? new Date(status.startedAt).toISOString() : undefined,
      failureCode: status.failureCode,
      failureReason: status.failureReason,
      failureMessage: status.failureMessage,
      hint:
        status.hint ??
        String.raw`Grep the file for token-efficient debugging, e.g. grep -n "Error\|Exception" <path>`,
      notes: status.notes,
    },
  };
}

async function handleLogsDoctor(
  params: LogsHandlerParams,
  doctor: Readonly<{
    backend: LogBackend;
    checks: Readonly<Record<string, boolean>>;
    notes: readonly string[];
  }>,
): Promise<DaemonResponse> {
  const { session, ref, sessionStore } = params;
  const logPath = sessionStore.resolveAppLogPath(ref);
  const status = resolveSessionLogStatus(session, doctor.backend);
  return {
    ok: true,
    data: {
      path: logPath,
      active: status.active,
      state: status.state,
      backend: status.backend,
      checks: doctor.checks,
      failureCode: status.failureCode,
      failureReason: status.failureReason,
      failureMessage: status.failureMessage,
      hint: status.hint,
      notes: mergeLogDoctorNotes(doctor.notes, status),
    },
  };
}

async function handleLogsMark(
  marker: string,
  ref: SessionRef,
  sessionStore: SessionStore,
  env: NodeJS.ProcessEnv,
): Promise<DaemonResponse> {
  const logPath = sessionStore.resolveAppLogPath(ref);
  await appendAppLogMarker(logPath, marker, env);
  return { ok: true, data: { path: logPath, marked: true, ...currentLogCursor(logPath) } };
}

function handleLogsClear(params: LogsHandlerParams): DaemonResponse {
  const cleared = clearStoppedSessionAppLog(params);
  return { ok: true, data: { ...cleared, ...currentLogCursor(cleared.path) } };
}

/** Reads only: it starts no stream, stops none, and works on a stopped stream's log. */
function handleLogsRead(
  params: LogsHandlerParams,
  plan: Extract<ExecutableLogsRuntimePlan, { kind: 'read' }>,
  backend: LogBackend,
): DaemonResponse {
  const { session, ref, sessionStore } = params;
  const logPath = sessionStore.resolveAppLogPath(ref);
  const page = readAppLogPage(logPath, { limit: plan.limit, cursor: plan.cursor });
  const status = resolveSessionLogStatus(session, backend);
  return {
    ok: true,
    data: {
      path: logPath,
      active: status.active,
      state: status.state,
      backend: status.backend,
      ...page,
    },
  };
}

/** The position a later `logs read` resumes from to see only what is written after this command. */
function currentLogCursor(logPath: string): { cursor?: string } {
  const cursor = readAppLogEndCursor(logPath);
  return cursor === undefined ? {} : { cursor };
}

async function handleLogsClearRestart(
  params: LogsHandlerParams,
  appBundleId: string,
  owner: RuntimeOwnerRef,
  start: AppLogRuntimeOperations['appLogStart'],
): Promise<DaemonResponse> {
  const { session, sessionStore } = params;
  if (session.appLog) {
    // The stream is replaced and its files cleared behind it: nobody captures that completion, and
    // an open record left here would refuse the start this path exists to serve.
    await finishSessionAppLog({
      intent: 'disposal',
      ref: params.ref,
      sessionStore,
    });
  }
  const cleared = clearStoppedSessionAppLog(params);
  const cursor = currentLogCursor(cleared.path);
  const started = await startSessionAppLog(params, appBundleId, start, owner);
  return started.ok ? { ok: true, data: { ...cleared, restarted: true, ...cursor } } : started;
}

async function handleLogsStart(
  params: LogsHandlerParams,
  appBundleId: string,
  owner: RuntimeOwnerRef,
  start: AppLogRuntimeOperations['appLogStart'],
): Promise<DaemonResponse> {
  const { session } = params;
  if (session.appLog) {
    return errorResponse('INVALID_ARGS', 'app log already streaming; run logs stop first');
  }
  return await startSessionAppLog(params, appBundleId, start, owner);
}

async function handleLogsStop(params: LogsHandlerParams): Promise<DaemonResponse> {
  const { session, ref, sessionStore } = params;
  if (!session.appLog) {
    return errorResponse('INVALID_ARGS', 'no app log stream active');
  }
  const outPath = sessionStore.resolveAppLogPath(ref);
  // A stream that failed on its own reports why, read before the stop clears it.
  const failed = inspectSessionAppLog(session);
  const failure =
    failed.state === 'failed' && failed.failureCode
      ? {
          state: 'failed',
          failureCode: failed.failureCode,
          failureReason: failed.failureReason,
          failureMessage: failed.failureMessage,
        }
      : {};
  // Bound to this request's session lifetime, so a successor that takes the name is never judged.
  const binding = bindSessionAppLog(sessionStore, ref);
  let pending: AppError | undefined;
  try {
    await finishSessionAppLog({ intent: 'capture', ref: params.ref, sessionStore });
  } catch (error) {
    if (!(error instanceof AppError) || error.details?.cleanupStatus !== 'cleanup-pending') {
      throw error;
    }
    pending = error;
  }
  // Cleanup is owed while the stream stays bound, whether the finish threw or a completion replayed
  // from the record returned; the next `logs stop` retries it. A stream the follow-up cleanup
  // released has stopped.
  if (binding.readCurrent()) {
    return logsStopCleanupPending(
      pending?.message ?? 'App log cleanup could not be confirmed',
      pending?.details ?? {
        reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
        cleanupStatus: 'cleanup-pending',
      },
      failure,
    );
  }
  return { ok: true, data: { path: outPath, stopped: true, ...failure } };
}

/** `logs stop` whose cleanup is owed: a retryable refusal that keeps the stream for the retry. */
function logsStopCleanupPending(
  message: string,
  details: Readonly<Record<string, unknown>> | undefined,
  failure: Readonly<Record<string, unknown>>,
): DaemonResponse {
  const hint = details?.hint;
  return errorResponse(
    'COMMAND_FAILED',
    message,
    { ...details, ...failure, retriable: true },
    { retriable: true, ...(typeof hint === 'string' ? { hint } : {}) },
  );
}

async function startSessionAppLog(
  params: LogsHandlerParams,
  appBundleId: string,
  start: AppLogRuntimeOperations['appLogStart'],
  owner: RuntimeOwnerRef,
): Promise<DaemonResponse> {
  const { session, sessionName, ref, sessionStore } = params;
  const outputPath = sessionStore.resolveAppLogPath(ref);
  const resourcePath = appLogResourceStore.resolvePath(sessionStore.resolveSessionDir(sessionName));
  try {
    // Taken before the stream starts, so a read from it returns the stream's first line.
    const cursor = currentLogCursor(outputPath);
    const fence = createNextAppLogFence({
      ledger: params.appLogAdmissionLedger,
      resourcePath,
      device: session.device,
    });
    bindSessionAppLog(sessionStore, params.ref).assertAdoptable();
    const result = await start({
      sessionId: sessionName,
      lifetimeId: ref.lifetime.journalId,
      appBundleId,
      outputPath,
      pidPath: sessionStore.resolveAppLogPidPath(ref),
      fence,
    });
    await adoptStartedSessionAppLog({
      admissionLedger: params.appLogAdmissionLedger,
      ref: params.ref,
      sessionStore,
      device: session.device,
      owner,
      fence,
      pendingHandle: result.pendingHandle,
      envelope: result.envelope,
      throwIfCanceled: params.throwIfCanceled ?? (() => {}),
    });
    return {
      ok: true,
      data: {
        path: outputPath,
        started: true,
        ...(result.relaunched ? { relaunched: true } : {}),
        ...cursor,
      },
    };
  } catch (error) {
    const normalized = recordSessionAppLogFailure({
      ref: params.ref,
      sessionStore,
      error,
    });
    return { ok: false, error: normalized };
  }
}
function requireAudioSeams(params: ObservabilityInput): Parameters<typeof handleAudioCommand>[0] {
  if (!params.bindDevice || !params.inspectFacts) {
    throw new AppError('COMMAND_FAILED', 'Device runtime gateway is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  if (!params.audioProbeAdmissionLedger) {
    throw new AppError('COMMAND_FAILED', 'Audio probe admission ledger is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  return {
    req: params.req,
    sessionName: params.sessionName,
    sessionStore: params.sessionStore,
    inspectFacts: params.inspectFacts,
    platformServices: params.platformServices,
    bindDevice: params.bindDevice,
    audioProbeAdmissionLedger: params.audioProbeAdmissionLedger,
    throwIfCanceled: params.throwIfCanceled ?? (() => {}),
  };
}

function requireLogsHandlerParams(
  params: ObservabilityInput & { session: SessionState; ref: SessionRef },
): LogsHandlerParams {
  if (!params.bindDevice) {
    throw new AppError('COMMAND_FAILED', 'Device runtime gateway is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  if (!params.appLogAdmissionLedger) {
    throw new AppError('COMMAND_FAILED', 'App-log admission ledger is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  return {
    ...params,
    bindDevice: params.bindDevice,
    platformServices: params.platformServices,
    appLogAdmissionLedger: params.appLogAdmissionLedger,
  };
}
