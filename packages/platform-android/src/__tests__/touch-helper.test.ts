import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import { AppError } from '@agent-device/kernel/errors';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import { doubleTapAndroid } from '../input-actions.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { executeAndroidTouchPlan } from '../touch-executor.ts';
import { lowerAndroidTouchPlan } from '../touch-plan-lowering.ts';
import {
  ANDROID_TOUCH_PLAN_PROTOCOL,
  executeAndroidTouchHelperPlan,
  normalizeAndroidTouchHelperGestureRequest,
  readAndroidTouchHelperFinalRecord,
  readAndroidTouchHelperViewportReading,
} from '../touch-helper.ts';
import { readAndroidTouchInjectionRefusal } from '../snapshot-helper-session.ts';
import { resolveAndroidHelperArtifact } from '../helper-package-install.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';
import {
  ANDROID_TOUCH_HELPER_MANIFEST as manifest,
  ANDROID_TOUCH_HELPER_VIEWPORT as viewport,
  androidTouchHelperResultRecord as resultRecord,
  currentVersionAdb,
  flingPlan,
  longPressPlan,
  makeIsolatedDevice,
} from './touch-helper.fixtures.ts';

vi.mock('../helper-package-install.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helper-package-install.ts')>();
  return {
    ...actual,
    resolveAndroidHelperArtifact: vi.fn(async () => ({
      apkPath: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.apkPath,
      manifest: {
        ...manifest,
        sha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
      },
    })),
  };
});

beforeEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

afterEach(async () => {
  delete process.env.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  await resetAndroidSnapshotHelperSessions();
});

test('single-pointer plans normalize to a swipe request', () => {
  const request = normalizeAndroidTouchHelperGestureRequest(lowerAndroidTouchPlan(flingPlan()));
  assert.equal(request.kind, 'swipe');
  assert.equal(request.pointers.length, 1);
  assert.equal(request.durationMs, 100);
});

test('dual-pointer plans normalize to a transform request and preserve exact samples', () => {
  const pan = buildGesturePlan(
    {
      intent: 'pan',
      pointerCount: 2,
      origin: { x: 200, y: 300 },
      delta: { x: 20, y: 10 },
      durationMs: 32,
    },
    viewport,
  );
  const request = normalizeAndroidTouchHelperGestureRequest(lowerAndroidTouchPlan(pan));

  assert.equal(request.kind, 'transform');
  assert.equal(request.durationMs, 32);
  assert.deepEqual(
    request.pointers,
    pan.pointers.map((pointer) => ({
      pointerId: pointer.pointerId,
      samples: pointer.samples.map(({ offsetMs, point }) => ({ offsetMs, x: point.x, y: point.y })),
    })),
  );
});

test('a multi-finger tap normalizes to a tap request with one stationary path per contact', () => {
  const tap = buildGesturePlan(
    {
      intent: 'tap',
      points: [
        { x: 100, y: 200 },
        { x: 200, y: 300 },
        { x: 300, y: 400 },
      ],
      holdMs: 40,
    },
    viewport,
  );
  const request = normalizeAndroidTouchHelperGestureRequest(lowerAndroidTouchPlan(tap));

  assert.deepEqual(request, {
    kind: 'tap',
    durationMs: 40,
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, x: 100, y: 200 },
          { offsetMs: 40, x: 100, y: 200 },
        ],
      },
      {
        pointerId: 1,
        samples: [
          { offsetMs: 0, x: 200, y: 300 },
          { offsetMs: 40, x: 200, y: 300 },
        ],
      },
      {
        pointerId: 2,
        samples: [
          { offsetMs: 0, x: 300, y: 400 },
          { offsetMs: 40, x: 300, y: 400 },
        ],
      },
    ],
  });
});

test('long press lowers to a stationary single-pointer helper request', () => {
  const request = normalizeAndroidTouchHelperGestureRequest(longPressPlan());
  assert.equal(request.kind, 'swipe');
  assert.equal(request.durationMs, 120_000);
  assert.deepEqual(request.pointers[0]?.samples, [
    { offsetMs: 0, x: 20, y: 30 },
    { offsetMs: 120_000, x: 20, y: 30 },
  ]);
});

test('readAndroidTouchHelperFinalRecord extracts the snapshot-helper protocol record', () => {
  const record = readAndroidTouchHelperFinalRecord(
    [
      resultRecord({
        ok: 'true',
        kind: 'transform',
        helperApiVersion: '1',
        injectedEvents: '24',
        elapsedMs: '315',
      }),
      'INSTRUMENTATION_CODE: 0',
    ].join('\n'),
  );
  assert.equal(record.kind, 'transform');
  assert.equal(record.injectedEvents, '24');
  assert.equal(record.elapsedMs, '315');
});

test('readAndroidTouchHelperFinalRecord throws a structured error for ok=false records', () => {
  assert.throws(
    () =>
      readAndroidTouchHelperFinalRecord(
        [
          resultRecord({
            ok: 'false',
            errorType: 'java.lang.IllegalStateException',
            message: 'injectInputEvent returned false',
          }),
          'INSTRUMENTATION_CODE: 1',
        ].join('\n'),
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'injectInputEvent returned false');
      assert.equal(error.details?.errorType, 'java.lang.IllegalStateException');
      return true;
    },
  );
});

test('readAndroidTouchHelperFinalRecord names a refused injection with its dispatch evidence', () => {
  assert.throws(
    () =>
      readAndroidTouchHelperFinalRecord(
        [
          resultRecord({
            ok: 'false',
            errorType: 'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
            message: 'injectInputEvent returned false',
            injectedEvents: '2',
            refusedEvent: 'DOWN',
          }),
          'INSTRUMENTATION_CODE: 1',
        ].join('\n'),
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.details?.reason, 'android-touch-injection-refused');
      assert.equal(
        error.details?.errorType,
        'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
      );
      assert.equal(error.details?.dispatched, 'unknown');
      assert.equal(error.details?.injectedEvents, 2);
      assert.equal(error.details?.refusedEvent, 'DOWN');
      assert.ok(error.details?.helper);
      assert.match(error.message, /DOWN/);
      return true;
    },
  );
});

test('readAndroidTouchInjectionRefusal rejects a malformed refusal record', () => {
  const refusalType = 'com.callstack.agentdevice.snapshothelper.InputInjectionRefused';
  const valid = { errorType: refusalType, injectedEvents: '2', refusedEvent: 'DOWN' };
  assert.deepEqual(readAndroidTouchInjectionRefusal(valid), {
    errorType: refusalType,
    injectedEvents: 2,
    refusedEvent: 'DOWN',
  });
  for (const malformed of [
    { ...valid, injectedEvents: undefined },
    { ...valid, injectedEvents: '' },
    { ...valid, injectedEvents: '-1' },
    { ...valid, injectedEvents: '2.5' },
    { ...valid, injectedEvents: '1e3' },
    { ...valid, injectedEvents: ' 2' },
    { ...valid, injectedEvents: '9007199254740993' },
    { ...valid, refusedEvent: undefined },
    { ...valid, refusedEvent: '' },
    { ...valid, refusedEvent: '   ' },
    { ...valid, errorType: 'java.lang.IllegalStateException' },
  ]) {
    assert.equal(
      readAndroidTouchInjectionRefusal(malformed),
      undefined,
      `expected ${JSON.stringify(malformed)} to stay unclassified`,
    );
  }
});

test('a malformed refusal record stays the ordinary helper failure', () => {
  assert.throws(
    () =>
      readAndroidTouchHelperFinalRecord(
        [
          resultRecord({
            ok: 'false',
            errorType: 'com.callstack.agentdevice.snapshothelper.InputInjectionRefused',
            message: 'injectInputEvent returned false',
            injectedEvents: '-1',
            refusedEvent: 'DOWN',
          }),
          'INSTRUMENTATION_CODE: 1',
        ].join('\n'),
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'ANDROID_TOUCH_HELPER_REPORTED_FAILURE');
      assert.equal(error.details?.reason, undefined);
      return true;
    },
  );
});

test('readAndroidTouchHelperFinalRecord throws when no final result record is present', () => {
  assert.throws(() => readAndroidTouchHelperFinalRecord('INSTRUMENTATION_CODE: 0'), {
    message: 'Android automation helper did not return a final result',
  });
});

test('Android double tap sends one helper gesture at the requested coordinates', async () => {
  const device = makeIsolatedDevice();
  const controller = new AbortController();
  const payloads: unknown[] = [];
  let dispatchedSignal: AbortSignal | undefined;
  await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async (args, options) => {
        assert.deepEqual(args.slice(0, 9), [
          'shell',
          'am',
          'instrument',
          '-w',
          '-e',
          'mode',
          'gesture',
          '-e',
          'payloadBase64',
        ]);
        payloads.push(JSON.parse(Buffer.from(args[9]!, 'base64').toString('utf8')));
        dispatchedSignal = options?.signal;
        return {
          exitCode: 0,
          stdout: resultRecord({ ok: 'true', kind: 'doubleTap', injectedEvents: '4' }),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await doubleTapAndroid(device, 108, 216, controller.signal),
  );
  assert.deepEqual(payloads, [
    { protocol: ANDROID_TOUCH_PLAN_PROTOCOL, kind: 'doubleTap', x: 108, y: 216 },
  ]);
  assert.equal(dispatchedSignal, controller.signal);
});

test('Android double tap discloses the helper gesture result like every other gesture', async () => {
  const device = makeIsolatedDevice();
  const result = await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async () => ({
        exitCode: 0,
        stdout: resultRecord({
          ok: 'true',
          kind: 'doubleTap',
          injectedEvents: '4',
          elapsedMs: '9',
        }),
        stderr: '',
      })),
    },
    { serial: device.id },
    async () => await doubleTapAndroid(device, 108, 216),
  );
  assert.ok(result);
  assert.equal(result.helperKind, 'doubleTap');
  assert.equal(result.injectedEvents, 4);
  assert.equal(result.helperTransport, 'instrumentation');
});

test('Android double tap refuses a helper that cannot plan it, before any tap is sent', async () => {
  const device = makeIsolatedDevice();
  vi.mocked(resolveAndroidHelperArtifact).mockResolvedValueOnce({
    apkPath: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.apkPath,
    manifest: {
      ...manifest,
      helperApiVersion: 2,
      sha256: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.sha256,
    },
  } as Awaited<ReturnType<typeof resolveAndroidHelperArtifact>>);
  let instrumentCalls = 0;
  await assert.rejects(
    async () =>
      await withAndroidAdbProvider(
        {
          exec: currentVersionAdb(async () => {
            instrumentCalls += 1;
            return { exitCode: 0, stdout: '', stderr: '' };
          }),
        },
        { serial: device.id },
        async () => await doubleTapAndroid(device, 108, 216),
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'UNSUPPORTED_OPERATION');
      assert.equal(error.details?.reason, 'android-double-tap-helper-unsupported');
      assert.equal(error.details?.dispatched, 'no');
      assert.equal(error.details?.helperApiVersion, 2);
      assert.equal(error.details?.requiredHelperApiVersion, 3);
      return true;
    },
  );
  assert.equal(instrumentCalls, 0);
});

test('one-shot gesture instruments the snapshot-helper runner with the touch-plan payload', async () => {
  const device = makeIsolatedDevice();
  let capturedArgs: readonly string[] | undefined;
  let capturedTimeoutMs: number | undefined;
  const result = await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async (args, options) => {
        capturedArgs = args;
        capturedTimeoutMs = options?.timeoutMs;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({
              ok: 'true',
              kind: 'swipe',
              helperApiVersion: '1',
              injectedEvents: '4',
              elapsedMs: '12',
            }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.deepEqual(capturedArgs?.slice(0, 9), [
    'shell',
    'am',
    'instrument',
    '-w',
    '-e',
    'mode',
    'gesture',
    '-e',
    'payloadBase64',
  ]);
  assert.equal(capturedArgs?.at(-1), manifest.instrumentationRunner);
  assert.equal(capturedTimeoutMs, 45_000);

  const payload = JSON.parse(Buffer.from(capturedArgs![9]!, 'base64').toString('utf8'));
  assert.equal(payload.protocol, ANDROID_TOUCH_PLAN_PROTOCOL);
  assert.equal(payload.kind, 'swipe');
  assert.deepEqual(
    payload.pointers[0].samples.map(({ offsetMs }: { offsetMs: number }) => offsetMs),
    [0, 17, 33, 50, 67, 83, 100],
  );

  assert.equal(result.backend, 'android-helper');
  assert.equal(result.helperVersion, manifest.version);
  assert.equal(result.installReason, 'current');
  assert.equal(result.helperTransport, 'instrumentation');
  assert.equal(result.helperKind, 'swipe');
  assert.equal(result.injectedEvents, 4);
  assert.equal(result.elapsedMs, 12);
});

test('executor sends lowered endpoint samples to the helper transport', async () => {
  const device = makeIsolatedDevice();
  let capturedSamples: Array<{ offsetMs: number; x: number; y: number }> | undefined;
  await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async (args) => {
        const payloadBase64 = args[args.indexOf('payloadBase64') + 1];
        const payload = JSON.parse(Buffer.from(payloadBase64!, 'base64').toString('utf8')) as {
          pointers: Array<{ samples: Array<{ offsetMs: number; x: number; y: number }> }>;
        };
        capturedSamples = payload.pointers[0]?.samples;
        return {
          exitCode: 0,
          stdout: [resultRecord({ ok: 'true', kind: 'swipe' }), 'INSTRUMENTATION_CODE: 0'].join(
            '\n',
          ),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () =>
      await executeAndroidTouchPlan(
        device,
        buildGesturePlan(
          {
            intent: 'pan',
            origin: { x: 200, y: 300 },
            delta: { x: 100, y: -80 },
            durationMs: 64,
          },
          viewport,
        ),
      ),
  );

  assert.deepEqual(
    capturedSamples?.map(({ offsetMs }) => offsetMs),
    [0, 16, 32, 48, 64],
  );
  assert.deepEqual(capturedSamples?.[2], { offsetMs: 32, x: 250, y: 260 });
});

test('a provider-supplied snapshotHelperArtifact overrides the bundled artifact for touch', async () => {
  const device = makeIsolatedDevice();
  const providerArtifact = {
    ...ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    manifest: {
      ...ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest,
      packageName: 'com.example.provider.snapshothelper',
      instrumentationRunner: 'com.example.provider.snapshothelper/.SnapshotInstrumentation',
    },
  };
  vi.mocked(resolveAndroidHelperArtifact).mockClear();

  let probeArgs: string[] | undefined;
  let installArgs: string[] | undefined;
  let instrumentArgs: string[] | undefined;
  const result = await withAndroidAdbProvider(
    {
      // ADB-backed provider carrying a helper artifact but no native touch implementation:
      // gestures must install and run the provider's helper, same as snapshots do, never the
      // bundled artifact resolver.
      exec: async (args) => {
        if (args.join(' ').includes('dumpsys package')) {
          probeArgs = [...args];
          return {
            exitCode: 0,
            stdout: `Package [${providerArtifact.manifest.packageName}] (0):\n    versionCode=1`,
            stderr: '',
          };
        }
        if (args[0] === 'install') {
          installArgs = [...args];
          return { exitCode: 0, stdout: 'Success', stderr: '' };
        }
        instrumentArgs = [...args];
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', kind: 'swipe', injectedEvents: '4', elapsedMs: '12' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      },
      snapshotHelperArtifact: providerArtifact,
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
  );

  assert.equal(vi.mocked(resolveAndroidHelperArtifact).mock.calls.length, 0);
  assert.ok(probeArgs?.includes(providerArtifact.manifest.packageName));
  assert.equal(installArgs?.at(-1), providerArtifact.apkPath);
  assert.equal(instrumentArgs?.at(-1), providerArtifact.manifest.instrumentationRunner);
  assert.equal(result.installReason, 'outdated');
  assert.equal(result.helperVersion, providerArtifact.manifest.version);
  assert.equal(result.helperTransport, 'instrumentation');
});

test('one-shot gesture timeout extends beyond the plan duration for long-running gestures', async () => {
  const device = makeIsolatedDevice();
  let capturedTimeoutMs: number | undefined;
  await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async (_args, options) => {
        capturedTimeoutMs = options?.timeoutMs;
        return {
          exitCode: 0,
          stdout: [resultRecord({ ok: 'true', kind: 'swipe' }), 'INSTRUMENTATION_CODE: 0'].join(
            '\n',
          ),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await executeAndroidTouchHelperPlan(device, longPressPlan(120_000)),
  );

  assert.equal(capturedTimeoutMs, 135_000);
});

test('one-shot gesture failure propagates as a structured COMMAND_FAILED error', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      {
        exec: currentVersionAdb(async () => ({
          exitCode: 1,
          stdout: [
            resultRecord({
              ok: 'false',
              errorType: 'java.lang.IllegalStateException',
              message: 'injectInputEvent returned false',
            }),
            'INSTRUMENTATION_CODE: 1',
          ].join('\n'),
          stderr: '',
        })),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'injectInputEvent returned false');
      assert.equal(error.details?.errorType, 'java.lang.IllegalStateException');
      return true;
    },
  );
});

test('unparseable output with a zero exit code reports a parse failure', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      { exec: currentVersionAdb(async () => ({ exitCode: 0, stdout: 'garbage', stderr: '' })) },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    { message: 'Android automation helper output could not be parsed' },
  );
});

test('unparseable output with a non-zero exit code reports a helper failure', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      { exec: currentVersionAdb(async () => ({ exitCode: 1, stdout: '', stderr: 'boom' })) },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    { message: 'Android automation helper failed before returning parseable output' },
  );
});

test('a parsed helper result with a non-zero exit keeps the recognized adb failure details', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      {
        exec: currentVersionAdb(async () => ({
          exitCode: 1,
          stdout: [resultRecord({ ok: 'true', kind: 'swipe' }), 'INSTRUMENTATION_CODE: 0'].join(
            '\n',
          ),
          stderr: 'adb: device offline',
        })),
      },
      { serial: device.id },
      async () => await executeAndroidTouchHelperPlan(device, lowerAndroidTouchPlan(flingPlan())),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.message, 'Android automation helper failed');
      assert.equal(error.details?.adbFailure, 'device_offline');
      assert.equal(typeof error.details?.hint, 'string');
      assert.equal(error.details?.retriable, true);
      return true;
    },
  );
});

test('one-shot viewport instruments the snapshot-helper runner and validates bounds', async () => {
  const device = makeIsolatedDevice();
  let capturedArgs: readonly string[] | undefined;
  const viewportResult = await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async (args) => {
        capturedArgs = args;
        return {
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', x: '10', y: '20', width: '300', height: '500' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        };
      }),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(capturedArgs, [
    'shell',
    'am',
    'instrument',
    '-w',
    '-e',
    'mode',
    'viewport',
    manifest.instrumentationRunner,
  ]);
  assert.deepEqual(viewportResult, { viewport: { x: 10, y: 20, width: 300, height: 500 } });
});

test('one-shot viewport reports the input method window it read beside the app window', async () => {
  // #2500: the scroll owner needs the live IME bounds, and the helper already walked the window list
  // that contains them. They arrive in the same absolute screen space as the app window.
  const device = makeIsolatedDevice();
  const reading = await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async () => ({
        exitCode: 0,
        stdout: [
          resultRecord({
            ok: 'true',
            x: '0',
            y: '120',
            width: '1080',
            height: '2000',
            keyboardX: '0',
            keyboardY: '1600',
            keyboardWidth: '1080',
            keyboardHeight: '520',
          }),
          'INSTRUMENTATION_CODE: 0',
        ].join('\n'),
        stderr: '',
      })),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(reading, {
    viewport: { x: 0, y: 120, width: 1080, height: 2000 },
    keyboard: { x: 0, y: 1600, width: 1080, height: 520 },
  });
});

test('a helper that reports no input method window yields no keyboard rather than a zero frame', async () => {
  // An installed helper older than the keyboard read omits the keys entirely; a helper that cannot
  // see the IME must not become evidence that every scroll is blocked.
  const device = makeIsolatedDevice();
  const reading = await withAndroidAdbProvider(
    {
      exec: currentVersionAdb(async () => ({
        exitCode: 0,
        stdout: [
          resultRecord({
            ok: 'true',
            x: '0',
            y: '0',
            width: '1080',
            height: '2280',
            keyboardX: '0',
            keyboardY: '1600',
            keyboardWidth: '1080',
          }),
          'INSTRUMENTATION_CODE: 0',
        ].join('\n'),
        stderr: '',
      })),
    },
    { serial: device.id },
    async () => await readAndroidTouchHelperViewportReading(device),
  );

  assert.deepEqual(reading, { viewport: { x: 0, y: 0, width: 1080, height: 2280 } });
});

test('one-shot viewport rejects invalid bounds', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      {
        exec: currentVersionAdb(async () => ({
          exitCode: 0,
          stdout: [
            resultRecord({ ok: 'true', x: '0', y: '0', width: '0', height: '500' }),
            'INSTRUMENTATION_CODE: 0',
          ].join('\n'),
          stderr: '',
        })),
      },
      { serial: device.id },
      async () => await readAndroidTouchHelperViewportReading(device),
    ),
    { code: 'COMMAND_FAILED' },
  );
});

test('one-shot viewport failure preserves its structured message and error type', async () => {
  const device = makeIsolatedDevice();
  await assert.rejects(
    withAndroidAdbProvider(
      {
        exec: currentVersionAdb(async () => ({
          exitCode: 1,
          stdout: [
            resultRecord({
              ok: 'false',
              errorType: 'java.lang.SecurityException',
              message: 'UiAutomation is unavailable',
            }),
            'INSTRUMENTATION_CODE: 1',
          ].join('\n'),
          stderr: 'instrumentation failed',
        })),
      },
      { serial: device.id },
      async () => await readAndroidTouchHelperViewportReading(device),
    ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'UiAutomation is unavailable');
      assert.equal(error.details?.errorType, 'java.lang.SecurityException');
      return true;
    },
  );
});
