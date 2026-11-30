import assert from 'node:assert/strict';
import { beforeEach, test } from 'vitest';
import { readAndroidCaptureFailureReason } from '@agent-device/contracts/android-snapshot-quality';
import { AppError } from '@agent-device/kernel/errors';
import {
  captureAndroidSnapshotWithHelper,
  parseAndroidSnapshotHelperOutput,
  resolveAndroidSnapshotHelperCaptureOptions,
} from '../snapshot-helper-capture.ts';
import { resetAndroidSnapshotHelperRetirements } from '../snapshot-helper-retirement.ts';
import type { AndroidAdbExecutor } from '../snapshot-helper-types.ts';
import {
  androidHelperRuntimeProbeResult,
  isAndroidHelperRuntimeProbe,
} from './snapshot-helper-session.fixtures.ts';

beforeEach(() => {
  resetAndroidSnapshotHelperRetirements();
});

test('custom helper package keeps its relative instrumentation runner fallback', () => {
  const adb: AndroidAdbExecutor = async () => ({ exitCode: 0, stdout: '', stderr: '' });
  const custom = resolveAndroidSnapshotHelperCaptureOptions({
    adb,
    packageName: 'com.example.snapshot',
  });
  const bundled = resolveAndroidSnapshotHelperCaptureOptions({ adb });
  assert.equal(custom.runner, 'com.example.snapshot/.SnapshotInstrumentation');
  assert.equal(
    bundled.runner,
    'com.callstack.agentdevice.snapshothelper.v2/com.callstack.agentdevice.snapshothelper.SnapshotInstrumentation',
  );
});

test('one-shot capture that resolves during cancellation retires before rejecting', async () => {
  const controller = new AbortController();
  const cancellation = new Error('wait deadline exceeded');
  const events: string[] = [];
  let releaseRetirement: (() => void) | undefined;
  const retirementCanFinish = new Promise<void>((resolve) => {
    releaseRetirement = resolve;
  });
  const adb: AndroidAdbExecutor = async (args, options) => {
    if (args.join(' ').includes('am instrument')) {
      assert.equal(
        args.at(-1),
        'com.callstack.agentdevice.snapshothelper.v2/com.callstack.agentdevice.snapshothelper.SnapshotInstrumentation',
      );
      return await new Promise((resolve) => {
        const onAbort = () => {
          events.push('instrumentation-resolved');
          resolve({
            exitCode: 0,
            stdout: helperOutput('<hierarchy></hierarchy>'),
            stderr: '',
          });
        };
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        if (options?.signal?.aborted) onAbort();
      });
    }
    if (isAndroidHelperRuntimeProbe(args)) return androidHelperRuntimeProbeResult();
    assert.deepEqual(args, [
      'shell',
      'am',
      'force-stop',
      'com.callstack.agentdevice.snapshothelper.v2',
    ]);
    // The retirement stop must not inherit the aborted command signal; it bounds itself.
    assert.ok(!options?.signal?.aborted);
    events.push('retirement-started');
    await retirementCanFinish;
    events.push('retirement-finished');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const capture = captureAndroidSnapshotWithHelper({
    adb,
    deviceKey: 'android:emulator-5554',
    signal: controller.signal,
  });
  let rejected = false;
  void capture.catch(() => {
    rejected = true;
    events.push('capture-rejected');
  });

  controller.abort(cancellation);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(rejected, false);
  assert.deepEqual(events, ['instrumentation-resolved', 'retirement-started']);

  releaseRetirement?.();
  await assert.rejects(capture, cancellation);
  assert.deepEqual(events, [
    'instrumentation-resolved',
    'retirement-started',
    'retirement-finished',
    'capture-rejected',
  ]);
});

test('canceled one-shot capture reports the cancellation and the next capture recovers the device', async () => {
  const controller = new AbortController();
  const cancellation = new Error('wait deadline exceeded');
  const events: string[] = [];
  let stopCount = 0;
  const adb: AndroidAdbExecutor = async (args, options) => {
    if (args.join(' ').includes('am force-stop')) {
      stopCount += 1;
      events.push(`force-stop-${stopCount}`);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (isAndroidHelperRuntimeProbe(args)) {
      // The first read happens while Android still runs the helper; the next says it is gone.
      events.push('pidof');
      return androidHelperRuntimeProbeResult(stopCount === 1 ? 'occupied' : 'released');
    }
    events.push(`instrument-${stopCount}`);
    if (stopCount === 0) {
      return await new Promise((_resolve, reject) => {
        const onAbort = () => reject(options?.signal?.reason);
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        if (options?.signal?.aborted) onAbort();
      });
    }
    return {
      exitCode: 0,
      stdout: helperOutput('<hierarchy><node text="recovered" /></hierarchy>'),
      stderr: '',
    };
  };
  const canceledCapture = captureAndroidSnapshotWithHelper({
    adb,
    deviceKey: 'android:emulator-5554',
    signal: controller.signal,
  });
  controller.abort(cancellation);

  // The ownership question never replaces the reason this command stopped.
  await assert.rejects(canceledCapture, cancellation);
  const recovered = await captureAndroidSnapshotWithHelper({
    adb,
    deviceKey: 'android:emulator-5554',
  });

  assert.match(recovered.xml, /recovered/);
  assert.deepEqual(events, [
    'instrument-0',
    'force-stop-1',
    'pidof',
    'force-stop-2',
    'pidof',
    'instrument-2',
  ]);
});

test('a helper failure reported under a zero am exit status keeps its own reason', async () => {
  // `am instrument` exits 0 after the helper finished with ok=false, as an emulator answered a
  // capture of an app whose main thread never served its window.
  const adb: AndroidAdbExecutor = async (args) => {
    if (isAndroidHelperRuntimeProbe(args)) return androidHelperRuntimeProbeResult();
    return {
      exitCode: 0,
      stdout: [
        'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
        'INSTRUMENTATION_RESULT: errorType=java.util.concurrent.TimeoutException',
        'INSTRUMENTATION_RESULT: message=Timed out waiting for the accessibility hierarchy',
        'INSTRUMENTATION_RESULT: ok=false',
        'INSTRUMENTATION_CODE: 1',
      ].join('\n'),
      stderr: '',
    };
  };

  await assert.rejects(
    captureAndroidSnapshotWithHelper({ adb, deviceKey: 'android:emulator-5554' }),
    (error: unknown) =>
      error instanceof AppError &&
      readAndroidCaptureFailureReason(error) === 'accessibility-timeout' &&
      error.details?.errorType === 'java.util.concurrent.TimeoutException',
  );
});

function helperOutput(xml: string, resultLines: readonly string[] = []): string {
  return [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_STATUS: helperApiVersion=1',
    'INSTRUMENTATION_STATUS: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_STATUS: chunkIndex=0',
    'INSTRUMENTATION_STATUS: chunkCount=1',
    `INSTRUMENTATION_STATUS: payloadBase64=${Buffer.from(xml, 'utf8').toString('base64')}`,
    'INSTRUMENTATION_STATUS_CODE: 1',
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_RESULT: helperApiVersion=1',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_RESULT: outputFormat=uiautomator-xml',
    ...resultLines,
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}

// The helper publishes the display's extent beside its density (#3182), and the transport reader
// keeps an omitted pair absent rather than carrying a zero the host would have to second-guess.
test('parseAndroidSnapshotHelperOutput carries the helper display extent beside its density (#3182)', () => {
  const parsed = parseAndroidSnapshotHelperOutput(
    helperOutput('<hierarchy><node text="row" /></hierarchy>', [
      'INSTRUMENTATION_RESULT: pixelDensity=2.625',
      'INSTRUMENTATION_RESULT: displayWidth=1080',
      'INSTRUMENTATION_RESULT: displayHeight=2400',
    ]),
  );

  assert.equal(parsed.metadata.pixelDensity, 2.625);
  assert.equal(parsed.metadata.displayWidth, 1080);
  assert.equal(parsed.metadata.displayHeight, 2400);
});

test('parseAndroidSnapshotHelperOutput reads the window types the helper could not serialize', () => {
  const read = (resultLines: string[]) =>
    parseAndroidSnapshotHelperOutput(
      helperOutput('<hierarchy><node text="row" /></hierarchy>', resultLines),
    ).metadata.missingRootWindowTypes;

  assert.deepEqual(read(['INSTRUMENTATION_RESULT: missingRootWindowTypes=2,1']), [2, 1]);
  assert.deepEqual(read(['INSTRUMENTATION_RESULT: missingRootWindowTypes=']), []);
  assert.equal(read([]), undefined, 'an older helper omits the field');
});

test('parseAndroidSnapshotHelperOutput leaves the display extent absent when the helper omits it (#3182)', () => {
  const parsed = parseAndroidSnapshotHelperOutput(
    helperOutput('<hierarchy><node text="row" /></hierarchy>', [
      'INSTRUMENTATION_RESULT: pixelDensity=2.625',
    ]),
  );

  assert.equal(parsed.metadata.displayWidth, undefined);
  assert.equal(parsed.metadata.displayHeight, undefined);
});
