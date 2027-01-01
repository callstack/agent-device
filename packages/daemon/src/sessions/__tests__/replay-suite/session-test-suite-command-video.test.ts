import { AppError } from '@agent-device/kernel/errors';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import { withTestSessionLock } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { getReplayExecution } from '@agent-device/replay-port/replay-backend-registry';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
/** Per-attempt recording is finalized exactly once after cancellation. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import { SessionStore } from '../../../core/session-store.ts';
import type { SessionState } from '../../../core/session-state.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import {
  makeAndroidSession,
  makeIosSession,
} from '../../../__tests__/support/session-factories.ts';
import { runReplayTestCommand } from '@agent-device/replay-port/test-command';
import {
  replayInvokeOverDispatch,
  splitReplayCommandRequest,
} from '@agent-device/replay-port/replay-dispatch-envelope';
import {
  ANDROID_EMULATOR,
  createLiveTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { replayScriptSourceBundleFor } from '../../../__tests__/support/replay-script-source-fixture.ts';
import {
  unavailableBindDevice,
  unavailableBindExactDevice,
} from '../../../__tests__/support/unavailable-device-runtime-gateway.ts';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import type { RecordRuntimeHandlerParams } from '../../handlers/record-runtime.ts';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { ScreenRecordingLiveHandle } from '@agent-device/contracts/screen-recording-runtime';
import { createReplayTestVideoOwner } from '../../handlers/session-replay-video-owner.ts';
import {
  createReplaySession,
  replayDaemonDependencies,
} from '../../handlers/session-replay-command.ts';

const recordRuntimeMocks = vi.hoisted(() => ({
  handleRecordCommand: vi.fn(),
}));

vi.mock('../../handlers/record-runtime.ts', () => ({
  handleRecordCommand: recordRuntimeMocks.handleRecordCommand,
}));

beforeEach(() => {
  vi.useRealTimers();
  recordRuntimeMocks.handleRecordCommand.mockReset();
});

type RecordCommandCall = [RecordRuntimeHandlerParams];

type RecordVideoFixture = {
  root: string;
  replayPath: string;
  sessionStore: SessionStore;
  nestedRequests: DaemonRequest[];
  events: string[];
};

type MockRecordingState = {
  recordingPath: string;
  events: string[];
  finish: ScreenRecordingLiveHandle['finish'];
  liveSlotCleared: boolean;
};

function createRecordVideoFixture(): RecordVideoFixture {
  const root = mkdtempForTestSync('agent-device-replay-record-video-');
  const replayPath = path.join(root, 'flow.ad');
  fs.writeFileSync(replayPath, 'open "Demo"\nclick "Continue"\n');
  return {
    root,
    replayPath,
    sessionStore: new SessionStore(path.join(root, 'sessions'), createLiveTestHostEnvironment()),
    nestedRequests: [],
    events: [],
  };
}

function installMockRecordingHandler(sessionStore: SessionStore, state: MockRecordingState): void {
  recordRuntimeMocks.handleRecordCommand.mockImplementation(
    async (params: { req: DaemonRequest }): Promise<DaemonResponse> =>
      await handleMockRecordCommand({
        req: params.req,
        sessionStore,
        state,
      }),
  );
}

async function handleMockRecordCommand(params: {
  req: DaemonRequest;
  sessionStore: SessionStore;
  state: MockRecordingState;
}): Promise<DaemonResponse> {
  const { req, sessionStore, state } = params;
  const action = req.positionals?.[0];
  if (action === 'start') return startMockRecording({ req, sessionStore, state });
  if (action === 'stop') return stopMockRecording({ req, sessionStore, state });
  return { ok: false, error: { code: 'INVALID_ARGS', message: 'unexpected record action' } };
}

function startMockRecording(params: {
  req: DaemonRequest;
  sessionStore: SessionStore;
  state: MockRecordingState;
}): DaemonResponse {
  const { req, sessionStore, state } = params;
  state.events.push('record:start');
  state.recordingPath = req.positionals?.[1] ?? '';
  const session = sessionStore.get(req.session);
  if (session) {
    const outPath = state.recordingPath;
    const handle: ScreenRecordingLiveHandle = {
      inspect: () => ({
        backend: 'test',
        outPath,
        startedAt: Date.now(),
        scope: 'app',
        showTouches: false,
        recordOnlySession: false,
        gestureEvents: [],
      }),
      appendGestureEvents: () => {},
      setTouchReferenceFrame: () => {},
      setRunnerSessionId: () => {},
      invalidate: () => {},
      skipOverlay: () => {},
      finish: state.finish,
      forceCleanup: async () => ({ status: 'cleaned' }),
      [Symbol.asyncDispose]: async () => {},
    };
    session.screenRecording = {
      handle,
      envelope: createDurableResourceEnvelope({
        resourceKind: 'screen-recording',
        sessionId: session.name,
        device: { id: session.device.id, family: 'apple', appleOs: 'ios', kind: 'simulator' },
        owner: localRuntimeOwner('apple'),
        fence: { token: `${session.name}-fence`, generation: 1 },
        lifecycle: 'open',
        descriptor: { version: 1, body: { recordingId: session.name } },
        metadata: { phase: 'active' },
      }),
    };
  }
  return { ok: true, data: { recording: 'started', outPath: state.recordingPath } };
}

async function stopMockRecording(params: {
  req: DaemonRequest;
  sessionStore: SessionStore;
  state: MockRecordingState;
}): Promise<DaemonResponse> {
  const { req, sessionStore, state } = params;
  state.events.push('record:stop');
  const session = sessionStore.get(req.session);
  if (session) {
    await session.screenRecording?.handle.finish();
    session.screenRecording = undefined;
    state.liveSlotCleared = sessionStore.get(req.session)?.screenRecording === undefined;
  }
  fs.writeFileSync(state.recordingPath, 'video');
  return {
    ok: true,
    data: {
      recording: 'stopped',
      outPath: state.recordingPath,
      artifacts: [
        {
          field: 'outPath',
          artifactType: 'screen-recording',
          path: state.recordingPath,
          fileName: path.basename(state.recordingPath),
        },
      ],
    },
  };
}

function expectRecordVideoCalls(params: {
  generatedSession: string;
  startFlags: DaemonRequest['flags'];
  artifactsDir: string;
  admissionLedger: RecordRuntimeHandlerParams['admissionLedger'];
  requestScope: RecordRuntimeHandlerParams['requestScope'];
  throwIfCanceled: RecordRuntimeHandlerParams['throwIfCanceled'];
}): void {
  const { artifactsDir } = params;
  const [startCall, stopCall] = requireRecordVideoCalls();
  expectRecordRuntimeCall(startCall, params);
  assert.notEqual(startCall.requestScope.signal, params.requestScope.signal);
  const attemptId = startCall.req.meta?.requestId;
  assert.ok(attemptId);
  markRequestCanceled(attemptId);
  try {
    assert.throws(
      startCall.throwIfCanceled,
      (error) => error instanceof AppError && error.details?.reason === 'request_canceled',
    );
  } finally {
    clearRequestCanceled(attemptId);
  }
  assert.deepEqual(startCall.req.positionals, [
    'start',
    path.join(artifactsDir, 'attempt-1', 'recording.mp4'),
  ]);
  assert.deepEqual(startCall.req.flags, params.startFlags);
  expectRecordRuntimeCall(stopCall, params);
  assert.strictEqual(stopCall.bindDevice, unavailableBindDevice);
  assert.strictEqual(stopCall.requestScope, params.requestScope);
  assert.strictEqual(stopCall.throwIfCanceled, params.throwIfCanceled);
  assert.deepEqual(stopCall.req.positionals, ['stop']);
  assert.deepEqual(stopCall.req.flags, {});
}

function requireRecordVideoCalls(): [RecordRuntimeHandlerParams, RecordRuntimeHandlerParams] {
  const calls = recordRuntimeMocks.handleRecordCommand.mock.calls as RecordCommandCall[];
  assert.equal(calls.length, 2);
  const startCall = calls[0]?.[0];
  const stopCall = calls[1]?.[0];
  if (!startCall || !stopCall) throw new Error('Expected record start and stop calls');
  return [startCall, stopCall];
}

function expectRecordRuntimeCall(
  call: RecordRuntimeHandlerParams,
  expected: Pick<
    Parameters<typeof expectRecordVideoCalls>[0],
    'generatedSession' | 'admissionLedger'
  >,
): void {
  assert.equal(call.sessionName, expected.generatedSession);
  assert.equal(call.req.session, expected.generatedSession);
  assert.strictEqual(call.bindExactDevice, unavailableBindExactDevice);
  assert.strictEqual(call.admissionLedger, expected.admissionLedger);
}

async function runRecordVideoSuite(params: {
  flags: DaemonRequest['flags'];
  throwIfCanceled: RecordRuntimeHandlerParams['throwIfCanceled'];
  makeAttemptSession?: (name: string) => SessionState;
}) {
  await getReplayExecution();
  vi.useFakeTimers({ now: 1_000 });
  const { root, replayPath, sessionStore, nestedRequests, events } = createRecordVideoFixture();
  const finish = vi.fn(async () => ({
    status: 'completed' as const,
    result: {
      backend: 'test',
      outPath: path.join(root, 'capture.mp4'),
      startedAt: 1,
      completedAt: 2,
      scope: 'app' as const,
      showTouches: false,
      recordOnlySession: false,
    },
  }));
  const recordingState: MockRecordingState = {
    recordingPath: '',
    events,
    finish,
    liveSlotCleared: false,
  };
  installMockRecordingHandler(sessionStore, recordingState);
  const screenRecordingAdmissionLedger = createScreenRecordingAdmissionLedger();
  const requestScope = {
    signal: new AbortController().signal,
    diagnostics: { emit: () => {} },
    progress: { report: () => {} },
  };
  const request: DaemonRequest = {
    token: 'token',
    session: 'default',
    command: 'test',
    positionals: [replayPath],
    flags: {
      ...params.flags,
      artifactsDir: path.join(root, 'artifacts'),
      replayScriptSources: [replayScriptSourceBundleFor(replayPath)],
    },
    meta: { cwd: root, requestId: 'record-video-suite' },
  };
  const video = createReplayTestVideoOwner({
    platformServices: daemonPlatformServicesFixture(),
    sessionStore,
    sessionRef: (name) => sessionStore.lookup(name),
    withSessionExecutionLock: withTestSessionLock,
    bindDevice: unavailableBindDevice,
    bindExactDevice: unavailableBindExactDevice,
    screenRecordingAdmissionLedger,
    requestScope,
    throwIfCanceled: params.throwIfCanceled,
    suiteRequest: request,
  });
  if (!video) throw new Error('Expected replay video owner');

  const responsePromise = runReplayTestCommand({
    ...splitReplayCommandRequest(request),
    host: sessionStore.host,
    session: createReplaySession('default', path.join(root, 'daemon.log'), sessionStore),
    createSession: (sessionName, logPath) =>
      createReplaySession(sessionName, logPath, sessionStore),
    video,
    runAttempt: async (_name, _requestId, task) => await task(),
    cleanupSession: async () => {},
    dependencies: replayDaemonDependencies,
    invoke: replayInvokeOverDispatch(async (nestedReq) => {
      nestedRequests.push(nestedReq);
      if (nestedReq.command === 'open') {
        const provisionalSession = (params.makeAttemptSession ?? makeIosSession)(nestedReq.session);
        sessionStore.publish(nestedReq.session, provisionalSession);
        const hookResponse = await nestedReq.internal?.openLifecycle?.beforeDispatch?.();
        if (hookResponse && !hookResponse.ok) return hookResponse;
        events.push('open:dispatch');
      }
      return { ok: true, data: { session: nestedReq.session } };
    }, request),
  });
  await vi.advanceTimersByTimeAsync(4_000);
  const response = await responsePromise;
  vi.useRealTimers();

  if (!response) throw new Error('Expected response');
  if (!response.ok) throw new Error(response.error.message);
  const suite = response.data as {
    tests?: Array<{ session?: string; artifactsDir?: string }>;
  };
  const testResult = suite.tests?.[0] ?? {};
  const { session: generatedSession, artifactsDir } = testResult;
  if (typeof generatedSession !== 'string') throw new Error('Expected generated test session');
  if (typeof artifactsDir !== 'string') throw new Error('Expected a test artifacts directory');
  return {
    finish,
    recordingState,
    events,
    nestedRequests,
    generatedSession,
    artifactsDir,
    admissionLedger: screenRecordingAdmissionLedger,
    requestScope,
  };
}

function readTimingEvents(artifactsDir: string) {
  return fs
    .readFileSync(path.join(artifactsDir, 'attempt-1', 'replay-timing.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type?: string; requestedDurationMs?: number });
}

test('test finalizes replay video exactly once when cancellation arrives after start', async () => {
  const cancellation = new Error('request canceled after recording start');
  const throwIfCanceled = vi
    .fn<() => void>()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw cancellation;
    });
  const run = await runRecordVideoSuite({
    flags: { recordVideo: true, replayKeepSession: false, saveScript: false, force: false },
    throwIfCanceled,
  });

  expectRecordVideoCalls({ ...run, startFlags: {}, throwIfCanceled });
  assert.equal(throwIfCanceled.mock.calls.length, 1);
  assert.equal(run.finish.mock.calls.length, 1);
  assert.equal(run.recordingState.liveSlotCleared, true);
  assert.deepEqual(run.events, ['record:start', 'open:dispatch', 'record:stop']);
  assert.deepEqual(
    readTimingEvents(run.artifactsDir)
      .map((event) => event.type)
      .filter((type) => type?.startsWith('video_')),
    ['video_recording_start', 'video_preroll_done', 'video_tail_start', 'video_recording_stop'],
  );
  assert.equal(
    run.nestedRequests.some((nestedReq) => nestedReq.flags?.recordVideo === true),
    false,
  );
});

test('test --record-video --hide-touches starts the attempt recording without the overlay and stops plainly', async () => {
  const throwIfCanceled = vi.fn<() => void>();
  const run = await runRecordVideoSuite({
    flags: { recordVideo: true, hideTouches: true },
    throwIfCanceled,
  });

  expectRecordVideoCalls({ ...run, startFlags: { hideTouches: true }, throwIfCanceled });
  assert.equal(
    run.nestedRequests.some(
      (nestedReq) => nestedReq.flags?.recordVideo === true || nestedReq.flags?.hideTouches,
    ),
    false,
  );
});

const lease = {
  leaseId: 'lease-1',
  tenantId: 'tenant-1',
  runId: 'run-1',
  backend: 'android-instance' as const,
};

test.each<[string, (name: string) => SessionState, number[]]>([
  ['a local iOS simulator', makeIosSession, [0, 2_000]],
  ['a local Android emulator', makeAndroidSession, [0, 2_000]],
  [
    'a physical Android device',
    (name) => makeAndroidSession(name, { device: { ...ANDROID_EMULATOR, kind: 'device' } }),
    [1_000, 3_000],
  ],
  ['a leased emulator', (name) => makeAndroidSession(name, { lease }), [1_000, 3_000]],
])('test --record-video pads the recording of %s', async (_label, makeAttemptSession, expected) => {
  const run = await runRecordVideoSuite({
    flags: { recordVideo: true },
    throwIfCanceled: vi.fn<() => void>(),
    makeAttemptSession,
  });

  assert.deepEqual(
    readTimingEvents(run.artifactsDir)
      .filter(({ type }) => type === 'video_preroll_done' || type === 'video_tail_start')
      .map((event) => event.requestedDurationMs),
    expected,
  );
});

test('test --hide-touches without --record-video records nothing and keeps the flag off attempts', async () => {
  const run = await runRecordVideoSuite({
    flags: { hideTouches: true },
    throwIfCanceled: vi.fn<() => void>(),
  });

  assert.equal(recordRuntimeMocks.handleRecordCommand.mock.calls.length, 0);
  assert.equal(
    run.nestedRequests.some((nestedReq) => nestedReq.flags?.hideTouches !== undefined),
    false,
  );
});
