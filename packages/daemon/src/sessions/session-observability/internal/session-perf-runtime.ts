import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonArtifact, DaemonResponse } from '@agent-device/kernel/contracts';
import { expandSessionPath } from '@agent-device/host-kit/session-paths';
import path from 'node:path';
import { realpathSync, statSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { cp, rename, rm } from 'node:fs/promises';
import { type PerfCaptureAdmissionLedger } from '@agent-device/capture-kit/perf-capture-admission-ledger';
import {
  adoptStartedPerfCapture,
  finishLivePerfCapture,
  perfCaptureDurableResource,
  retainFailedPerfCaptureStart,
} from '@agent-device/capture-kit/perf-capture-session-resource';
import {
  parsePerfRuntimeRequest,
  type PerfRuntimePlan,
  type PerfRuntimeRequest,
  resolvePerfRuntimePlan,
} from '@agent-device/capture-kit/perf-runtime-plan';
import {
  PERF_SUPPORT,
  type PerfData,
  type PerfNativeCaptureSnapshot,
  type PerfProfileHandoff,
  type PerfRuntimeOperations,
} from '@agent-device/contracts/perf-runtime';
import type { SessionAction } from '@agent-device/contracts/session';
import {
  isRemovedAggregatePerfToken,
  PERF_AGGREGATE_REMOVED_ERROR_MESSAGE,
} from '@agent-device/contracts/observability';
import { publicPlatformString } from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS, normalizeError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type {
  BindDeviceRuntime,
  BindExactDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { perfProfileReportUse } from '@agent-device/contracts/platform-runtime-operations';
import type { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { requestCwd } from '../../../core/context.ts';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import { bindSessionPerfCapture } from '../../../core/session-capture-binding.ts';
import { withCaptureOutputOwnership } from '../../../core/capture-output-ownership.ts';
import {
  assertRequestOwnsCapture,
  assertTrackedPerformanceSourceLease,
  requestArtifactOwner,
  retainPerfReportSource,
} from '../../../resources/artifact-tracking.ts';
import type { ArtifactOwner } from '../../../core/tenant-owned-entry.ts';
import { recordSessionAction } from '../../../core/session-action-recorder.ts';
import {
  admitRuntimePlan,
  requireRuntimeBinding,
  unwrapAdmittedRuntimePlan,
  type AdmittedRuntimePlan,
} from '../../../core/session-runtime-admission.ts';
import {
  RUNTIME_GATEWAY_REASONS,
  unsupportedOperationResponse,
} from '../../../core/runtime-admission.ts';
import {
  PLATFORM_RUNTIME_REASONS,
  type BoundDeviceRuntime,
  type RuntimeOperationUnavailability,
} from '@agent-device/contracts/platform-runtime';
import { errorResponse } from '@agent-device/kernel/contracts';

export type PerfRuntimeHandlerParams = Readonly<{
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  bindExactDevice?: BindExactDeviceRuntime;
  requestScope?: PlatformRequestScope;
  perfCaptureAdmissionLedger?: PerfCaptureAdmissionLedger;
  throwIfCanceled(): void;
}>;

export async function handlePerfRuntimeCommand(
  params: PerfRuntimeHandlerParams,
): Promise<DaemonResponse> {
  const ref = params.sessionStore.lookup(params.sessionName);
  if (!ref) {
    return errorResponse('SESSION_NOT_FOUND', 'perf requires an active session. Run open first.');
  }
  const session = params.sessionStore.requireCurrent(ref);
  const bound = { ...params, ref };
  try {
    if (isRemovedAggregatePerfToken(params.req.positionals?.[0])) {
      throw new AppError('INVALID_ARGS', PERF_AGGREGATE_REMOVED_ERROR_MESSAGE);
    }
    validatePerfFlagPlacement(params.req);
    const area = params.req.positionals?.[0]?.toLowerCase();
    const kind = params.req.flags?.kind;
    const request = parsePerfRuntimeRequest({
      positionals: params.req.positionals,
      kind: area === 'cpu' || area === 'trace' ? kind : readString(kind),
      outPath: readString(params.req.flags?.out),
    });
    const plan = resolvePerfRuntimePlan(request, (action) => {
      const active = session.perfCapture;
      if (active) {
        assertRequestOwnsCapture(
          storedPerfCaptureOwner(active.envelope.metadata),
          params.req,
          'Performance capture',
        );
        return active.handle.inspect();
      }
      const last = session.lastPerfProfile;
      if (action !== 'report' || !last) return undefined;
      assertRequestOwnsCapture(last.owner, params.req, 'Performance capture');
      return last.profile;
    });
    if (plan.kind === 'capture-stop') {
      return recordSuccessfulPerfResponse(
        bound,
        await stopPerfCapture(bound, session, plan.request),
      );
    }
    const recorded =
      plan.kind === 'profile-report' && plan.request.kind !== 'xctrace'
        ? session.lastPerfProfile?.providerRuntime
        : undefined;
    if (plan.kind === 'profile-report' && recorded) {
      // A provider profile is admitted and reported by the exact owner that recorded it: its own
      // facts decide, and no other owner of the device is inspected or bound.
      return recordSuccessfulPerfResponse(
        bound,
        await reportStoppedProfile(bound, session, plan, () =>
          bindRecordingProvider(params, session, recorded),
        ),
      );
    }
    const admitted = await admitRuntimePlan({
      device: session.device,
      plan,
      inspectFacts: params.inspectFacts,
    });
    if (!admitted.admitted) {
      return unsupportedOperationResponse(
        'perf',
        admitted.fact,
        perfSupport(plan, admitted.operation, admitted.fact),
      );
    }
    return recordSuccessfulPerfResponse(
      bound,
      await executeAdmittedPerfPlan(bound, session, admitted),
    );
  } catch (error) {
    return { ok: false, error: normalizeError(error) };
  }
}

/** Refusals that hold for this device's platform or provider, where another device can help. */
const DEVICE_REFUSALS: ReadonlySet<string> = new Set([
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
]);

function perfSupport(
  plan: Exclude<PerfRuntimePlan, { kind: 'capture-stop' }>,
  operation: string,
  fact: RuntimeOperationUnavailability,
) {
  if (!DEVICE_REFUSALS.has(fact.reason) || !Object.hasOwn(PERF_SUPPORT, operation)) return;
  return {
    operation: perfCommandLabel(plan),
    targets: PERF_SUPPORT[operation as keyof typeof PERF_SUPPORT],
  };
}

function perfCommandLabel(plan: Exclude<PerfRuntimePlan, { kind: 'capture-stop' }>): string {
  switch (plan.kind) {
    case 'frames':
      return 'perf frames';
    case 'memory-sample':
      return 'perf memory sample';
    case 'memory-snapshot':
      return 'perf memory snapshot';
    case 'capture-start':
      return plan.request.area === 'cpu' ? 'perf cpu profile start' : 'perf trace start';
    case 'profile-report':
      return 'perf cpu profile report';
  }
}

function recordSuccessfulPerfResponse(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  response: DaemonResponse,
): DaemonResponse {
  if (!response.ok) return response;
  recordSessionAction(
    params.sessionStore,
    params.ref,
    params.req,
    'perf',
    isRecord(response.data) ? { ...response.data } : {},
  );
  return response;
}

// One exhaustive switch owns the typed plan-to-operation mapping; splitting it would duplicate
// the admission/runtime join this handler is meant to keep singular.
// fallow-ignore-next-line complexity
async function executeAdmittedPerfPlan(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  session: SessionState,
  admission: AdmittedRuntimePlan<Exclude<PerfRuntimePlan, { kind: 'capture-stop' }>>,
): Promise<DaemonResponse> {
  const { device, plan } = unwrapAdmittedRuntimePlan(admission);
  const bindDevice = requireRuntimeBinding(params.bindDevice);
  switch (plan.kind) {
    case 'frames': {
      const runtime = await bindDevice(device, plan.use);
      const result = await runtime.operations.perfFrames({ appId: session.appBundleId });
      return { ok: true, data: buildFramesResponse(session, result) };
    }
    case 'memory-sample': {
      const runtime = await bindDevice(device, plan.use);
      const result = await runtime.operations.perfMemorySample({ appId: session.appBundleId });
      return { ok: true, data: buildMemorySampleResponse(session, result) };
    }
    case 'memory-snapshot': {
      const runtime = await bindDevice(device, plan.use);
      const result = await runtime.operations.perfMemorySnapshot({
        appId: session.appBundleId,
        kind: plan.request.kind,
        outPath: plan.request.outPath
          ? expandSessionPath(plan.request.outPath, requestCwd(params.req, params.host))
          : undefined,
        artifactsDir: path.join(
          params.sessionStore.ensureSessionDir(params.sessionName),
          'artifacts',
        ),
      });
      return {
        ok: true,
        data: withCaptureOutputOwnership(
          buildMemorySnapshotResponse(session, result),
          params.req.internal?.publicNetworkOnly ? 'daemon' : 'caller',
          requestArtifactOwner(params.req),
        ),
      };
    }
    case 'capture-start': {
      const runtime = await bindDevice(device, plan.use);
      return await startPerfCapture(params, session, runtime, plan.request);
    }
    case 'profile-report':
      return await reportStoppedProfile(params, session, plan, () => bindDevice(device, plan.use));
  }
}

type ProfileReportPlan = Extract<PerfRuntimePlan, { kind: 'profile-report' }>;

/**
 * Reports a stopped CPU profile through the runtime `bind` returns. The caller decides the owner:
 * the ordinary admitted route, or the exact provider owner that recorded the profile.
 */
async function reportStoppedProfile(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  session: SessionState,
  plan: ProfileReportPlan,
  bind: () => Promise<BoundDeviceRuntime<typeof perfProfileReportUse>>,
): Promise<DaemonResponse> {
  const { isXctrace, last, tracePath, source } = selectReportProfile(params, session, plan);
  const runtime = await bind();
  const outPath = resolveNativeOutPath(params, plan.request.outPath, 'cpu-report.json');
  const data = await runtime.operations.perfProfileReport({
    appId: session.appBundleId,
    kind: plan.request.kind,
    tracePath: isXctrace ? (source?.path ?? tracePath) : tracePath,
    outPath,
    template: plan.request.template ?? (last?.kind === 'xctrace' ? last.template : undefined),
    profile: last,
  });
  return {
    ok: true,
    data: withCaptureOutputOwnership(
      { perf: 'reported', ...data },
      params.req.internal?.publicNetworkOnly ? 'daemon' : 'caller',
      requestArtifactOwner(params.req),
    ),
  };
}

function selectReportProfile(
  params: PerfRuntimeHandlerParams,
  session: SessionState,
  plan: ProfileReportPlan,
) {
  const isXctrace = plan.request.kind === 'xctrace';
  const requestedPath = plan.request.tracePath
    ? expandSessionPath(plan.request.tracePath, requestCwd(params.req, params.host))
    : undefined;
  const explicit =
    isXctrace && requestedPath ? resolveExplicitPerfSource(requestedPath) : undefined;
  const retained = retainedReportProfile(params, session, explicit);
  const tracePath = requestedPath ?? retained?.profile.outPath;
  if (retained) assertRequestOwnsCapture(retained.owner, params.req, 'Performance capture');
  const last = retained?.profile;
  assertReportable(session, plan.request, tracePath, last);
  const source = isXctrace || requestedPath ? (explicit ?? readPerfSource(tracePath)) : undefined;
  if (source) assertPerfSourceLease(params, source);
  return { isXctrace, last, tracePath, source };
}

function retainedReportProfile(
  params: PerfRuntimeHandlerParams,
  session: SessionState,
  explicit: PerfReportSource | undefined,
): SessionState['lastPerfProfile'] {
  const saved = session.lastPerfProfile;
  return explicit &&
    saved &&
    !canReadPerfOutput(params.req, saved.owner) &&
    !samePerfSource(explicit, saved.profile.outPath)
    ? undefined
    : saved;
}

function assertReportable(
  session: SessionState,
  request: ProfileReportPlan['request'],
  tracePath: string | undefined,
  last: PerfProfileHandoff | undefined,
): asserts tracePath is string {
  if (session.perfCapture) {
    throw new AppError(
      'INVALID_ARGS',
      'perf cpu profile report requires a stopped profile trace; stop the active capture first.',
    );
  }
  if (!tracePath) {
    throw new AppError(
      'INVALID_ARGS',
      'perf cpu profile report requires a stopped profile trace or tracePath option',
    );
  }
  if (!request.tracePath && last && request.kind !== last.kind) {
    throw new AppError(
      'INVALID_ARGS',
      'The requested kind does not match the stopped CPU profile.',
    );
  }
  if (
    request.kind !== 'xctrace' &&
    (!last || last.type !== 'cpu-profile' || !isAndroidProfileHandoff(last))
  ) {
    throw new AppError('INVALID_ARGS', 'Stopped Simpleperf profile metadata is malformed.');
  }
}

async function startPerfCapture(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  session: SessionState,
  runtime: Readonly<{
    owner: Parameters<typeof adoptStartedPerfCapture>[0]['owner'];
    operations: Pick<PerfRuntimeOperations, 'perfNativeCaptureStart'>;
  }>,
  request: Extract<PerfRuntimeRequest, { area: 'cpu' | 'trace' }>,
): Promise<DaemonResponse> {
  if (session.perfCapture) {
    return errorResponse('INVALID_ARGS', 'native perf capture already in progress');
  }
  if (!session.appBundleId) {
    return errorResponse('COMMAND_FAILED', 'No app is associated with this session.', {
      hint: 'Run open <app> first so perf can resolve the app process identity.',
    });
  }
  const fallback =
    request.kind === 'xctrace'
      ? `perf-${request.area === 'cpu' ? 'cpu-profile' : 'trace'}.trace`
      : request.kind === 'perfetto'
        ? 'app.perfetto-trace'
        : 'cpu.perf.data';
  const outPath = params.req.internal?.publicNetworkOnly
    ? path.join(
        params.sessionStore.ensureSessionDir(params.sessionName),
        `${randomUUID()}-${fallback}`,
      )
    : resolveNativeOutPath(params, request.outPath, fallback);
  const resourcePath = perfCaptureDurableResource.store.resolvePath(
    params.sessionStore.resolveSessionDir(params.sessionName),
  );
  const admissionLedger = requirePerfCaptureAdmissionLedger(params);
  const fence = perfCaptureDurableResource.createNextFence({
    admissionLedger,
    resourcePath,
    device: session.device,
  });
  const binding = bindSessionPerfCapture(
    params.sessionStore,
    params.ref,
    params.req.meta?.clientArtifactPaths?.outPath,
  );
  binding.assertAdoptable();
  const started = await runtime.operations
    .perfNativeCaptureStart({
      sessionId: params.sessionName,
      appId: session.appBundleId,
      mode: request.area === 'cpu' ? 'cpu-profile' : 'trace',
      kind: request.kind,
      template: request.template,
      outPath,
      fence,
    })
    .catch((error: unknown) => {
      if (
        error instanceof AppError &&
        error.details?.reason === DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason
      ) {
        retainFailedPerfCaptureStart({
          admissionLedger,
          binding,
          device: session.device,
          owner: runtime.owner,
          fence,
          resourcePath,
          failure: error,
        });
      }
      throw error;
    });
  const owner = requestArtifactOwner(params.req);
  await adoptStartedPerfCapture({
    admissionLedger,
    binding,
    device: session.device,
    owner: runtime.owner,
    fence,
    pendingHandle: started.pendingHandle,
    envelope: {
      ...started.envelope,
      metadata: {
        ...started.envelope.metadata,
        ...(params.req.internal?.publicNetworkOnly ? { remoteCaptureOutputPath: outPath } : {}),
        ...(owner.tenantId ? { remoteCaptureTenantId: owner.tenantId } : {}),
        remoteCaptureLease: owner.leaseVerifier,
      },
    },
    throwIfCanceled: params.throwIfCanceled,
  });
  return { ok: true, data: started.response };
}

function requirePerfCaptureAdmissionLedger(
  params: PerfRuntimeHandlerParams,
): PerfCaptureAdmissionLedger {
  if (params.perfCaptureAdmissionLedger) return params.perfCaptureAdmissionLedger;
  throw new AppError('COMMAND_FAILED', 'Perf capture admission ledger is not configured', {
    reason: RUNTIME_GATEWAY_REASONS.missing.reason,
  });
}

async function stopPerfCapture(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  session: SessionState,
  request: Extract<PerfRuntimeRequest, { area: 'cpu' | 'trace' }>,
): Promise<DaemonResponse> {
  const capture = session.perfCapture;
  if (!capture) return errorResponse('INVALID_ARGS', 'no active native perf capture');
  const metadata = capture.envelope.metadata;
  const owner = storedPerfCaptureOwner(metadata);
  assertRequestOwnsCapture(owner, params.req, 'Performance capture');
  const snapshot = capture.handle.inspect();
  const mismatchMessage = perfCaptureStopMismatch(snapshot, request);
  if (mismatchMessage) return errorResponse('INVALID_ARGS', mismatchMessage);
  if (request.outPath) {
    capture.handle.setOutputPath(
      expandSessionPath(request.outPath, requestCwd(params.req, params.host)),
    );
  }
  const completion = await finishLivePerfCapture({
    intent: 'capture',
    binding: bindSessionPerfCapture(params.sessionStore, params.ref),
  });
  const outPath = readString(completion.outPath);
  const daemonOwned = outPath !== undefined && metadata?.remoteCaptureOutputPath === outPath;
  if (request.area === 'cpu') {
    retainStoppedProfile(params, session, capture.envelope, completion, { owner, daemonOwned });
  }
  const clientOutPath = params.req.meta?.clientArtifactPaths?.outPath ?? capture.clientOutPath;
  const artifacts =
    daemonOwned && completion.kind === 'xctrace'
      ? [await publishXctraceDownload(outPath, clientOutPath, request.area === 'cpu')]
      : undefined;
  return {
    ok: true,
    data: withCaptureOutputOwnership(
      {
        ...completion,
        ...(clientOutPath ? { clientOutPath } : {}),
        ...(artifacts ? { artifacts } : {}),
      },
      daemonOwned ? 'daemon' : 'caller',
      owner,
    ),
  };
}

/**
 * Keeps a stopped CPU profile for `perf cpu profile report`. A provider profile also keeps the
 * runtime owner, device and fence that recorded it.
 */
function retainStoppedProfile(
  params: PerfRuntimeHandlerParams & { ref: SessionRef },
  session: SessionState,
  envelope: NonNullable<SessionState['perfCapture']>['envelope'],
  completion: PerfNativeCaptureSnapshot,
  artifact: Readonly<{ owner: ArtifactOwner; daemonOwned: boolean }>,
): void {
  const profile = readProfileHandoff(completion);
  if (artifact.daemonOwned) retainPerfReportSource(profile.outPath, artifact.owner);
  const { owner: runtimeOwner, fence } = envelope;
  params.sessionStore.update(params.ref, {
    lastPerfProfile: {
      profile,
      owner: artifact.owner,
      ...(runtimeOwner.kind === 'provider-runtime'
        ? { providerRuntime: { device: session.device, owner: runtimeOwner, fence } }
        : {}),
    },
  });
}

/**
 * A provider that lost the device would leave the ordinary route to another owner, such as host
 * adb, so a provider profile reports only through the exact owner that recorded it.
 */
async function bindRecordingProvider(
  params: PerfRuntimeHandlerParams,
  session: SessionState,
  recorded: NonNullable<NonNullable<SessionState['lastPerfProfile']>['providerRuntime']>,
) {
  if (recorded.device.id !== session.device.id) {
    throw new AppError('DEVICE_NOT_FOUND', 'The device that recorded this profile is gone.');
  }
  if (!params.bindExactDevice || !params.requestScope) {
    throw new AppError('COMMAND_FAILED', 'Exact runtime binding is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  return await params.bindExactDevice(
    recorded.device,
    recorded.owner,
    recorded.fence,
    perfProfileReportUse,
    params.requestScope,
  );
}

function storedPerfCaptureOwner(metadata: Record<string, unknown> | undefined): ArtifactOwner {
  return {
    tenantId: readString(metadata?.remoteCaptureTenantId),
    leaseVerifier: readString(metadata?.remoteCaptureLease) ?? null,
  };
}

function resolveExplicitPerfSource(tracePath: string) {
  const source = readPerfSource(tracePath);
  if (!source) {
    throw new AppError('INVALID_ARGS', 'tracePath must name a readable stopped profile trace.', {
      field: 'tracePath',
    });
  }
  return source;
}

type PerfReportSource = { path: string; stat: Stats };

function samePerfSource(source: PerfReportSource, otherPath: string): boolean {
  if (source.path === otherPath) return true;
  const other = readPerfSource(otherPath);
  return other?.stat.dev === source.stat.dev && other.stat.ino === source.stat.ino;
}

function assertPerfSourceLease(params: PerfRuntimeHandlerParams, source: PerfReportSource): void {
  for (const session of params.sessionStore.values()) {
    const retained = session.lastPerfProfile;
    if (retained && samePerfSource(source, retained.profile.outPath)) {
      assertRequestOwnsCapture(retained.owner, params.req, 'Performance capture');
    }
    const capture = session.perfCapture;
    const capturePath = capture && readString(capture.handle.inspect().outPath);
    if (capture && capturePath && samePerfSource(source, capturePath)) {
      assertRequestOwnsCapture(
        storedPerfCaptureOwner(capture.envelope.metadata),
        params.req,
        'Performance capture',
      );
    }
  }
  assertTrackedPerformanceSourceLease(source.path, source.stat, params.req);
}

function readPerfSource(tracePath: string): PerfReportSource | undefined {
  try {
    const resolved = realpathSync(tracePath);
    return { path: resolved, stat: statSync(resolved) };
  } catch {
    return undefined;
  }
}

function canReadPerfOutput(req: DaemonRequest, owner: ArtifactOwner): boolean {
  const reader = requestArtifactOwner(req);
  return owner.tenantId === reader.tenantId && owner.leaseVerifier === reader.leaseVerifier;
}

async function publishXctraceDownload(
  outPath: string,
  clientOutPath: string | undefined,
  keepForReport: boolean,
): Promise<DaemonArtifact> {
  const publishedPath = path.join(path.dirname(outPath), `${randomUUID()}.trace`);
  try {
    if (keepForReport) {
      await cp(outPath, publishedPath, { recursive: true, errorOnExist: true, force: false });
    } else {
      await rename(outPath, publishedPath);
    }
  } catch (error) {
    await rm(publishedPath, { recursive: true, force: true });
    throw error;
  }
  return {
    field: 'outPath',
    artifactType: 'performance',
    path: publishedPath,
    fileName: path.basename(clientOutPath ?? outPath),
    localPath: clientOutPath,
  };
}

function readProfileHandoff(snapshot: PerfNativeCaptureSnapshot): PerfProfileHandoff {
  if (isAppleProfileHandoff(snapshot) || isAndroidProfileHandoff(snapshot)) return snapshot;
  throw new AppError('COMMAND_FAILED', 'Stopped CPU profile metadata is malformed.');
}

function isAppleProfileHandoff(
  snapshot: PerfNativeCaptureSnapshot,
): snapshot is Extract<PerfProfileHandoff, { kind: 'xctrace' }> {
  return (
    snapshot.kind === 'xctrace' &&
    snapshot.mode === 'cpu-profile' &&
    typeof snapshot.outPath === 'string' &&
    typeof snapshot.template === 'string'
  );
}

function isAndroidProfileHandoff(
  snapshot: PerfNativeCaptureSnapshot,
): snapshot is Extract<PerfProfileHandoff, { kind: 'simpleperf' }> {
  return (
    snapshot.kind === 'simpleperf' &&
    snapshot.mode === 'cpu-profile' &&
    hasStringFields(snapshot, ['outPath', 'packageName', 'appPid', 'profilerPid', 'remotePath'])
  );
}

function hasStringFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.every((field) => typeof value[field] === 'string');
}

function perfCaptureStopMismatch(
  snapshot: PerfNativeCaptureSnapshot,
  request: Extract<PerfRuntimeRequest, { area: 'cpu' | 'trace' }>,
): string | undefined {
  const expectedMode = request.area === 'cpu' ? 'cpu-profile' : 'trace';
  if (snapshot.kind === request.kind && snapshot.mode === expectedMode) {
    return undefined;
  }
  return `No ${request.kind} ${expectedMode} is active for this session.`;
}

function buildFramesResponse(session: SessionState, result: PerfData): PerfData {
  return {
    ...baseResponse(session),
    metrics: { fps: enrichFrameMetricWithSessionContext(result.metric, session) },
    sampling: { fps: result.sampling },
  };
}

function enrichFrameMetricWithSessionContext(metric: unknown, session: SessionState): unknown {
  if (!isRecord(metric) || metric.available !== true) return metric;
  const relatedActions = buildRelatedPerfActions(session.actions, metric);
  return relatedActions.length === 0 ? metric : { ...metric, relatedActions };
}

function buildRelatedPerfActions(
  actions: SessionAction[],
  metric: PerfData,
): Array<{ command: string; at: string; offsetMs: number; target?: string }> {
  const windowStartedAtMs = parseIsoTime(metric.windowStartedAt);
  const windowEndedAtMs = parseIsoTime(metric.windowEndedAt) ?? parseIsoTime(metric.measuredAt);
  if (windowStartedAtMs === undefined || windowEndedAtMs === undefined) return [];
  return actions
    .filter(({ ts }) => ts >= windowStartedAtMs && ts <= windowEndedAtMs)
    .map((action) => ({
      command: action.command,
      at: new Date(action.ts).toISOString(),
      offsetMs: Math.max(0, Math.round(action.ts - windowStartedAtMs)),
      target: readActionTarget(action),
    }))
    .slice(-12);
}

function parseIsoTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function readActionTarget(action: SessionAction): string | undefined {
  for (const key of ['refLabel', 'ref', 'appName', 'appBundleId']) {
    const value = action.result?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function buildMemorySampleResponse(session: SessionState, result: PerfData): PerfData {
  return {
    ...baseResponse(session),
    metrics: { memory: result.metric },
    sampling: { memory: result.sampling },
  };
}

function buildMemorySnapshotResponse(session: SessionState, result: PerfData): PerfData {
  return {
    ...baseResponse(session),
    artifact: result.artifact,
    sampling: { snapshot: result.sampling },
    support: result.support,
  };
}

function baseResponse(session: SessionState): PerfData {
  return {
    session: session.name,
    platform: publicPlatformString(session.device),
    device: session.device.name,
    deviceId: session.device.id,
  };
}

function resolveNativeOutPath(
  params: PerfRuntimeHandlerParams,
  requestedPath: string | undefined,
  fallbackFileName: string,
): string {
  if (requestedPath) return expandSessionPath(requestedPath, requestCwd(params.req, params.host));
  return path.join(
    params.sessionStore.ensureSessionDir(params.sessionName),
    `${timestampToken()}-${fallbackFileName}`,
  );
}

function validatePerfFlagPlacement(req: DaemonRequest): void {
  const area = req.positionals?.[0]?.toLowerCase();
  const action = req.positionals?.[1]?.toLowerCase();
  if (
    req.flags?.out &&
    area !== 'cpu' &&
    area !== 'trace' &&
    !(area === 'memory' && action === 'snapshot')
  ) {
    throw new AppError(
      'INVALID_ARGS',
      '--out is only supported with perf memory snapshot, perf cpu profile, or perf trace',
    );
  }
}

function timestampToken(): string {
  return new Date().toISOString().replaceAll(/[:.]/g, '-');
}
function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
