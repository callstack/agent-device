import { getReplayExecution } from './replay-backend-registry.ts';
/** Runs the replay-test scheduler and its nested replay attempts. */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandFlags, DaemonWireRequest } from '@agent-device/contracts/command';
import type {
  ReplayDispatchOptions,
  ReplaySuiteResult,
  ReplaySuiteRecordingArtifact,
  ReplayScriptSourceBundle,
} from '@agent-device/contracts/replay';
import { REPLAY_SCRIPT_SOURCE_REQUIRED_MESSAGE } from '@agent-device/replay-port/script-source';
import { resolveReplayFormat, type ReplayScriptMetadata } from '@agent-device/ad-script';
import { expandSessionPath } from '@agent-device/host-kit/session-paths';
import { portableArtifactFileName } from '@agent-device/host-kit/path-resolution';
import type { ReplayCommand, ReplayTestCommand } from '@agent-device/replay-port/command-types';
import { appendReplayTraceEvent } from './session-replay-trace.ts';
import type {
  ReplayTestAttemptOutcome,
  ReplayTestBindAttemptCancellation,
  ReplayTestShardContext,
  ReplayTestSuiteRequest,
} from '@agent-device/contracts/replay-test-execution';
import { runReplayCommand } from './native-command.ts';
import { collectReplayActionArtifactPaths } from '@agent-device/replay-port/session-replay-runtime-artifacts';
import { AppError, asAppError, BOUNDED_COMPOSITE_REASONS } from '@agent-device/kernel/errors';
import {
  emitRequestProgress,
  clearRequestCanceled,
  getRequestSignal,
  isRequestCanceled,
  markRequestCanceled,
  registerRequestAbort,
} from '@agent-device/host-kit/request';

import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { buildReplayTestSourceDiscovery } from './session-test-source-discovery.ts';
import {
  buildReplayTestShardFlags,
  buildReplayTestShardTargetResolver,
  readReplayTestShardSelection,
} from '@agent-device/replay-port/session-test-shard-devices';
import {
  toReplayTestAttemptOutcome,
  toReplayTestFinalizeFailure,
} from '@agent-device/replay-port/session-test-outcome';
import {
  buildReplayTestVideoOpenLifecycle,
  finalizeReplayTestVideoRecording,
  startReplayTestVideoRecordingIfReady,
} from '@agent-device/replay-port/session-replay-video-recording';
import { REPLAY_ONLY_TEST_FLAG_REJECTIONS } from '@agent-device/replay-port/session-replay-test-policy';
import {
  errorResponse,
  type DaemonResponse,
  type DaemonResponseData,
} from '@agent-device/kernel/contracts';

/**
 * Binds one replay-test attempt to daemon request cancellation (#1478 P3b).
 *
 * The scheduler supplies the attempt deadline and owns its timeout. Every
 * registry interaction — registering the abort, relaying the parent request's abort so a
 * canceled suite stops its in-flight attempt, and clearing the entry — is host work and lives
 * here, next to the rest of the daemon adapter.
 */
export const bindReplayTestAttemptCancellation: ReplayTestBindAttemptCancellation = ({
  attemptId,
  parentAttemptId,
  deadlineAtMs,
}) => {
  const registration = registerRequestAbort(attemptId, parentAttemptId, {
    resultDeadlineMs: deadlineAtMs,
  });
  const clearParentRelay = relayReplayTestAbortFromParent(
    registration?.controller,
    parentAttemptId,
  );
  return {
    cancel: () => markRequestCanceled(attemptId),
    release: () => {
      clearParentRelay();
      clearRequestCanceled(attemptId);
    },
  };
};

function relayReplayTestAbortFromParent(
  controller: AbortController | undefined,
  parentRequestId: string | undefined,
): () => void {
  if (!parentRequestId || !controller) return () => {};
  const parentSignal = getRequestSignal(parentRequestId);
  if (!parentSignal || parentSignal === controller.signal) return () => {};

  const cancelRequest = () => {
    controller.abort(parentSignal.reason);
  };
  if (parentSignal.aborted) {
    cancelRequest();
    return () => {};
  }
  parentSignal.addEventListener('abort', cancelRequest, { once: true });
  return () => {
    parentSignal.removeEventListener('abort', cancelRequest);
  };
}

export function buildNestedReplayFlags(params: {
  parentFlags: CommandFlags | undefined;
  platform: ReplayScriptMetadata['platform'] | undefined;
  target: ReplayScriptMetadata['target'] | undefined;
  artifactsDir: string | undefined;
  shard?: ReplayTestShardContext;
  /** The one source bundle this attempt replays; `test`'s own multi-source list never fans in. */
  sourceBundle?: ReplayScriptSourceBundle;
}): CommandFlags | undefined {
  const { platform, target, artifactsDir, shard, sourceBundle } = params;
  const parentFlags = stripReplayTestHarnessFlags(params.parentFlags);
  if (
    platform === undefined &&
    target === undefined &&
    artifactsDir === undefined &&
    shard === undefined &&
    sourceBundle === undefined
  ) {
    return parentFlags;
  }
  return buildReplayTestShardFlags(
    {
      ...(parentFlags ?? {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(artifactsDir !== undefined ? { artifactsDir } : {}),
      ...(sourceBundle !== undefined ? { replayScriptSource: sourceBundle } : {}),
    },
    shard,
  );
}

/**
 * Strips what belongs to the SUITE rather than to one attempt: the harness's own
 * `--record-video` and its `--hide-touches`, and (#1802) `replayScriptSources` — the suite's whole
 * discovery result, which `buildNestedReplayFlags` replaces with the single `replayScriptSource`
 * this attempt runs.
 */
function stripReplayTestHarnessFlags(flags: CommandFlags | undefined): CommandFlags | undefined {
  if (!flags) return flags;
  if (
    flags.recordVideo !== true &&
    flags.hideTouches === undefined &&
    flags.replayScriptSources === undefined
  )
    return flags;
  const nestedFlags = { ...flags };
  delete nestedFlags.recordVideo;
  delete nestedFlags.hideTouches;
  delete nestedFlags.replayScriptSources;
  return Object.keys(nestedFlags).length > 0 ? nestedFlags : undefined;
}

export async function runReplayTestCommand(command: ReplayTestCommand): Promise<DaemonResponse> {
  const {
    request: req,
    session: { name: sessionName, logPath },
    createSession,
    runAttempt,
    invoke,
    cleanupSession,
    video,
  } = command;
  if (req.flags?.recordVideo === true && video === undefined) {
    return errorResponse(
      'COMMAND_FAILED',
      'Screen-recording runtime is not configured for replay video capture',
    );
  }
  // `test` shares replay execution below, but replay-only flags must not fan
  // into every nested suite attempt. Keep the raw-daemon defense declarative
  // and aligned with the command grammar; the CLI rejects these earlier.
  const flags = req.flags ?? {};
  for (const rejection of REPLAY_ONLY_TEST_FLAG_REJECTIONS) {
    if (rejection.requested(flags)) {
      return errorResponse('INVALID_ARGS', rejection.message);
    }
  }
  // Translating flags can reject them (mutually exclusive or non-positive shard counts).
  // That rejection has always surfaced as an INVALID_ARGS response, so it is caught here
  // rather than escaping the handler now that translation happens before the suite runs.
  const remoteSuite = Boolean(
    command.publicNetworkOnly || req.meta?.clientArtifactPaths?.artifactsDir,
  );
  let suiteRequest: ReplayTestSuiteRequest;
  // #1802: the caller expanded its own paths/globs and sent one script source bundle per
  // discovered source. `sourceBundles` is that list, keyed below by entry path so each nested
  // replay attempt executes exactly the text the caller read for that file.
  let sourceBundles: readonly ReplayScriptSourceBundle[];
  try {
    suiteRequest = {
      ...toReplayTestSuiteRequest(req, sessionName, command.host.cwd),
      ...(remoteSuite ? { suiteInvocationId: randomUUID() } : {}),
    };
    sourceBundles = requireReplayTestScriptSources(req);
  } catch (error) {
    const appErr = asAppError(error);
    return errorResponse(appErr.code, appErr.message);
  }
  const sourceBundlesByPath = new Map(sourceBundles.map((bundle) => [bundle.entry, bundle]));
  const outcome = await (
    await getReplayExecution()
  ).runReplayTestSuite({
    request: suiteRequest,
    // The host owns the request-global progress sink; the scheduler receives only the
    // narrow emit capability (#1478 P3b).
    emitProgress: emitRequestProgress,
    isCanceled: () => isRequestCanceled(req.meta?.requestId),
    emitDiagnostic,
    bindAttemptCancellation: bindReplayTestAttemptCancellation,
    runReplay: async ({
      filePath,
      sessionName: testSessionName,
      platform,
      target,
      requestId,
      artifactsDir,
      artifactPaths,
      onArtifactName,
      tracePath,
      appendTimingEvent,
      shard,
      onStep,
    }) => {
      const retainScreenshotNames =
        remoteSuite && resolveReplayFormat(filePath, req.flags?.replayBackend) === 'ad';
      const captureArtifacts = (
        remoteScreenshot: boolean,
        requested: string | undefined,
        response: DaemonResponse,
      ) => {
        if (!artifactPaths) return;
        for (const entry of collectReplayActionArtifactPaths(response)) artifactPaths.add(entry);
        if (!remoteScreenshot || !response.ok) return;
        const source = response.data?.path;
        if (typeof source !== 'string' || !artifactPaths.has(source)) return;
        // The script may come from either OS. Only its final component names the archive copy.
        const name = requested
          ? portableArtifactFileName(path.win32.basename(requested))
          : undefined;
        onArtifactName?.(source, name ?? path.basename(source));
      };

      const nestedFlags = buildNestedReplayFlags({
        parentFlags: req.flags,
        platform,
        target,
        artifactsDir,
        shard,
        sourceBundle: sourceBundlesByPath.get(filePath),
      });

      const attemptSession = createSession(testSessionName, logPath, 'replay');
      const attemptMeta = { ...req.meta, ...(requestId ? { requestId } : {}) };
      const videoRecordingParams = video
        ? {
            req: { ...req, meta: attemptMeta },
            sessionName: testSessionName,
            sessionStore: attemptSession.store,
            artifactsDir,
            appendTimingEvent,
            video,
          }
        : undefined;
      const openLifecycle = videoRecordingParams
        ? buildReplayTestVideoOpenLifecycle(videoRecordingParams)
        : undefined;
      const replayResponse = await runAttempt(testSessionName, requestId, () =>
        runReplayCommand({
          ...nestedReplayCommand(command, {
            request: {
              ...req,
              command: 'replay',
              session: testSessionName,
              positionals: [filePath],
              flags: nestedFlags,
              meta: attemptMeta,
            },
            openLifecycle,
          }),
          session: attemptSession,
          ...(command.createLaunchArgumentRefusal
            ? {
                readLaunchArgumentRefusal: command.createLaunchArgumentRefusal(attemptSession),
              }
            : {}),
          tracePath,
          appendTraceEvent: tracePath
            ? (path, event) => appendReplayTraceEvent(path, event, appendTimingEvent)
            : undefined,
          onStep,
          publicNetworkOnly: command.publicNetworkOnly,
          invoke: async (nestedReq) => {
            const startResponse = videoRecordingParams
              ? await startReplayTestVideoRecordingIfReady(videoRecordingParams)
              : undefined;
            if (startResponse && !startResponse.ok) return startResponse;
            // The resolved path supplies the archive name, not the daemon capture destination.
            const remoteScreenshot = retainScreenshotNames && nestedReq.command === 'screenshot';
            const requested = remoteScreenshot
              ? (nestedReq.positionals?.[0] ?? nestedReq.flags?.out)
              : undefined;
            const response = await invoke(
              remoteScreenshot ? withoutScreenshotDestination(nestedReq) : nestedReq,
            );
            captureArtifacts(remoteScreenshot, requested, response);
            return response;
          },
        }),
      );
      return withOriginalTestRefusalGuidance(toReplayTestAttemptOutcome(replayResponse));
    },
    finalizeAttempt: async ({
      sessionName: testSessionName,
      artifactPaths,
      artifactsDir,
      appendTimingEvent,
    }) => {
      if (!video) return undefined;
      return toReplayTestFinalizeFailure(
        await finalizeReplayTestVideoRecording({
          req,
          sessionName: testSessionName,
          sessionStore: createSession(testSessionName, logPath, 'finalize').store,
          artifactsDir,
          appendTimingEvent,
          artifactPaths,
          video,
        }),
      );
    },
    discoverSources: await buildReplayTestSourceDiscovery(sourceBundles, req.flags?.replayBackend),
    resolveShardTargets: buildReplayTestShardTargetResolver(req.flags, command.host.env),
    cleanupSession,
  });
  return outcome.status === 'completed'
    ? {
        ok: true,
        data: attachRemoteReplayTestArtifacts(
          outcome.data,
          req,
          command.recordingOutputs?.(),
          command.publicNetworkOnly,
        ),
      }
    : errorResponse(
        outcome.error.code,
        outcome.error.message,
        outcome.error.reason ? { reason: outcome.error.reason } : undefined,
      );
}

function withOriginalTestRefusalGuidance(
  attempt: ReplayTestAttemptOutcome,
): ReplayTestAttemptOutcome {
  if (
    attempt.status !== 'failed' ||
    attempt.error.details?.reason !== BOUNDED_COMPOSITE_REASONS.resourceUnsupported.reason
  )
    return attempt;
  const details = attempt.error.details;
  const hint =
    'Run the original test directly with its original paths and options in the live outer session, using the same --session value and private CLI context.';
  const divergence = details.divergence;
  const cause =
    divergence && typeof divergence === 'object' && 'cause' in divergence
      ? divergence.cause
      : undefined;
  const screen =
    divergence && typeof divergence === 'object' && 'screen' in divergence
      ? divergence.screen
      : undefined;
  const correctedDivergence =
    divergence && typeof divergence === 'object' && cause && typeof cause === 'object'
      ? {
          ...divergence,
          cause: { ...cause, hint },
          ...(screen &&
          typeof screen === 'object' &&
          'state' in screen &&
          screen.state === 'unavailable'
            ? { screen: { ...screen, hint } }
            : {}),
        }
      : divergence;
  return {
    ...attempt,
    error: {
      ...attempt.error,
      hint,
      details: {
        ...details,
        divergence: correctedDivergence,
        standaloneCommandName: 'test',
      },
    },
  };
}

/**
 * Projects remote suite paths from the daemon's archive root to the client's destination.
 * Public callers without a destination get safe relative paths and recording IDs.
 */
export function attachRemoteReplayTestArtifacts(
  data: ReplaySuiteResult,
  req: DaemonWireRequest,
  recordings: readonly ReplaySuiteRecordingArtifact[] = [],
  publicNetworkOnly = false,
): DaemonResponseData {
  const clientRoot = req.meta?.clientArtifactPaths?.artifactsDir;
  const daemonRoot = data.artifactsDir;
  if (!clientRoot && !publicNetworkOnly) {
    return recordings.length > 0 ? { ...data, recordingArtifacts: recordings } : data;
  }
  const clientSuiteRoot = daemonRoot
    ? path.join(clientRoot ?? '', path.basename(daemonRoot))
    : undefined;
  const project = (candidate: string) =>
    daemonRoot &&
    clientSuiteRoot &&
    (candidate === daemonRoot || candidate.startsWith(daemonRoot + path.sep))
      ? clientSuiteRoot + candidate.slice(daemonRoot.length)
      : path.basename(candidate);

  const projectResult = <T extends ReplaySuiteResult['tests'][number]>(test: T): T => {
    const artifactPaths = test.status === 'failed' && test.error.details?.artifactPaths;
    return {
      ...test,
      ...('artifactsDir' in test && test.artifactsDir
        ? { artifactsDir: project(test.artifactsDir) }
        : {}),
      ...(test.status === 'failed' && Array.isArray(artifactPaths)
        ? {
            error: {
              ...test.error,
              details: {
                ...test.error.details,
                artifactPaths: artifactPaths
                  .filter((value): value is string => typeof value === 'string')
                  .map(project),
              },
            },
          }
        : {}),
    };
  };
  const rewritten: DaemonResponseData = {
    ...data,
    artifactsDir: clientSuiteRoot,
    ...(recordings.length > 0
      ? {
          recordingArtifacts: recordings.map(({ path: recordingPath, ...recording }) => ({
            ...recording,
            ...(clientRoot && recordingPath ? { path: project(recordingPath) } : {}),
          })),
        }
      : {}),
    tests: data.tests.map(projectResult),
    failures: data.failures.map(projectResult),
  };

  // No attempt ever ran (e.g. every source was filtered out), so the directory the client would
  // try to download was never created — the rewritten paths above are still correct (they name
  // where the suite WOULD have put its output), just nothing to register a download for.
  if (!clientRoot || !daemonRoot || !fs.existsSync(daemonRoot)) return rewritten;

  return {
    ...rewritten,
    artifacts: [
      {
        field: 'artifactsDir',
        artifactType: 'test-artifacts',
        path: daemonRoot,
        // The download destination is the ROOT, not `clientSuiteRoot`: the archive's own
        // top-level entry already supplies the invocation-id segment on extraction.
        localPath: clientRoot,
        fileName: path.basename(daemonRoot),
      },
    ],
  };
}

/**
 * #1802: a `test` request states the script sources its suite runs, because the daemon opens no
 * caller path. Absent entirely means a client too old to send them; it is rejected as a typed
 * `AppError` so it travels the same translation-failure path the shard/flag rejections already
 * take, rather than adding a second refusal shape to the handler.
 */
function requireReplayTestScriptSources(
  req: DaemonWireRequest,
): readonly ReplayScriptSourceBundle[] {
  const sources = req.flags?.replayScriptSources;
  if (!sources) throw new AppError('INVALID_ARGS', REPLAY_SCRIPT_SOURCE_REQUIRED_MESSAGE);
  return sources;
}

/**
 * Translates a daemon `test` request into the scheduler's neutral request (#1478 P3b).
 *
 * `replayBackend` is deliberately not carried across: it selects an engine, and it has already
 * been applied here when building the source-discovery and shard-target capabilities.
 */
function toReplayTestSuiteRequest(
  req: DaemonWireRequest,
  sessionName: string,
  hostCwd: string,
): ReplayTestSuiteRequest {
  const flags = req.flags ?? {};
  const cwd = req.meta?.cwd;
  const artifactsDir = stringFlag(flags.artifactsDir);
  return {
    inputs: req.positionals ?? [],
    sessionName,
    cwd,
    requestId: req.meta?.requestId,
    platformFilter: flags.platform,
    artifactsDir:
      artifactsDir === undefined ? undefined : expandSessionPath(artifactsDir, cwd ?? hostCwd),
    failFast: flags.failFast === true,
    retries: numberFlag(flags.retries),
    timeoutMs: numberFlag(flags.timeoutMs),
    shard: readReplayTestShardSelection(flags),
  };
}

/**
 * One attempt's replay command inherits the suite command's admission facts and dispatch options;
 * the video open-lifecycle hook, when recording, rides beside the inherited options. The
 * launch-argument capability probe is not inherited: the scheduler builds one per attempt over
 * the attempt's own session.
 */
function withoutScreenshotDestination(request: DaemonWireRequest): DaemonWireRequest {
  const { out: _out, ...flags } = request.flags ?? {};
  return { ...request, positionals: request.positionals?.slice(1), flags };
}

function nestedReplayCommand(
  command: ReplayTestCommand,
  attempt: {
    request: DaemonWireRequest;
    openLifecycle: NonNullable<ReplayDispatchOptions['openLifecycle']> | undefined;
  },
): Pick<
  ReplayCommand,
  'request' | 'host' | 'publicNetworkOnly' | 'resolvedSessionScope' | 'dispatch' | 'dependencies'
> {
  const { host, publicNetworkOnly, resolvedSessionScope, dispatch, dependencies } = command;
  const nestedDispatch =
    dispatch || attempt.openLifecycle
      ? { ...dispatch, ...(attempt.openLifecycle ? { openLifecycle: attempt.openLifecycle } : {}) }
      : undefined;
  return {
    request: attempt.request,
    host,
    ...(publicNetworkOnly ? { publicNetworkOnly } : {}),
    ...(resolvedSessionScope ? { resolvedSessionScope } : {}),
    ...(nestedDispatch ? { dispatch: nestedDispatch } : {}),
    dependencies,
  };
}

function numberFlag(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function stringFlag(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
