import { test } from 'vitest';
import assert from 'node:assert/strict';
import { openAndroidApp } from '../app-lifecycle.ts';
import { fakeActivityQuery, withFakeAdb } from './test-utils/fake-adb.ts';

test('openAndroidApp shares the request cancellation across resolution and launch', async () => {
  const controller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  await withFakeAdb(
    (args, options) => {
      signals.push(options?.signal);
      return fakeActivityQuery(args) ?? 'Status: timeout\nActivity: com.example.app/.Main';
    },
    async ({ device, calls }) => {
      const opened = await openAndroidApp(device, 'com.example.app', {
        signal: controller.signal,
      });
      assert.equal(opened.launchedAppBundleId, 'com.example.app');
      assert.equal(calls.filter((args) => args[2] === 'start').length, 1);
      assert.equal(signals.length, calls.length);
      controller.abort();
      assert.ok(signals.every((signal) => signal?.aborted));
    },
  );
});

test('an aborted open does not start a boot poll', async () => {
  const canceled = new DOMException('Canceled', 'AbortError');
  await withFakeAdb(
    () => '',
    async ({ calls, device }) => {
      await assert.rejects(
        openAndroidApp({ ...device, booted: false }, 'com.example.app', {
          signal: AbortSignal.abort(canceled),
        }),
        (error) => error === canceled,
      );
      assert.deepEqual(calls, []);
    },
  );
});

test('activity launch and its missing-package probe share cancellation', async () => {
  const controller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  await withFakeAdb(
    (args, options) => {
      signals.push(options?.signal);
      return args[1] === 'am' ? { exitCode: 1 } : '';
    },
    async ({ device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.app', {
          activity: '.Main',
          signal: controller.signal,
        }),
        { code: 'APP_NOT_INSTALLED' },
      );
      controller.abort();
      assert.deepEqual(
        signals.map((signal) => signal?.aborted),
        [true, true],
      );
    },
  );
});

test.each(['pidof', 'force-stop', 'dumpsys'])(
  'cancellation during relaunch %s prevents a later launch',
  async (probe) => {
    const controller = new AbortController();
    const canceled = new DOMException('Canceled', 'AbortError');
    await withFakeAdb(
      (args, options) => {
        assert.equal(options?.signal, controller.signal);
        if (args.includes(probe)) controller.abort(canceled);
        if (args.includes('dumpsys'))
          return 'mCurrentFocus=Window{43 u0 com.android.launcher/.Launcher}';
        return '';
      },
      async ({ calls, device }) => {
        await assert.rejects(
          openAndroidApp(device, 'com.example.app', {
            terminateRunningApp: true,
            signal: controller.signal,
          }),
          (error) => error === canceled,
        );
        assert.ok(calls.at(-1)?.includes(probe));
      },
    );
  },
);

test('openAndroidApp does not launch a component resolved after cancellation', async () => {
  const controller = new AbortController();
  const canceled = new DOMException('Canceled', 'AbortError');
  await withFakeAdb(
    (args) => {
      controller.abort(canceled);
      return fakeActivityQuery(args);
    },
    async ({ calls, device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.app', { signal: controller.signal }),
        (error) => error === canceled,
      );
      assert.equal(calls.filter((args) => args[2] === 'start').length, 0);
    },
  );
});
