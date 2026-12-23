import { test } from 'vitest';
import assert from 'node:assert/strict';
import { openAndroidApp } from '../app-lifecycle.ts';
import { withFakeAdb } from './test-utils/fake-adb.ts';

test('openAndroidApp shares the request signal across resolution and fallback', async () => {
  const { signal } = new AbortController();
  await withFakeAdb(
    (args, options) => {
      assert.equal(options?.signal, signal);
      if (args.includes('-p')) return { exitCode: 1 };
      if (args.includes('resolve-activity')) return 'com.example.app/.Main';
      return 'Status: timeout\nActivity: com.example.app/.Main';
    },
    async ({ device, calls }) => {
      const opened = await openAndroidApp(device, 'com.example.app', { signal });
      assert.equal(opened, 'com.example.app');
      assert.equal(calls.length, 3);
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
  const { signal } = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  await withFakeAdb(
    (args, options) => {
      signals.push(options?.signal);
      return args[1] === 'am' ? { exitCode: 1 } : '';
    },
    async ({ device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.app', { activity: '.Main', signal }),
        { code: 'APP_NOT_INSTALLED' },
      );
      assert.deepEqual(signals, [signal, signal]);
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
      if (args.includes('-p')) return { exitCode: 1 };
      controller.abort(canceled);
      return 'com.example.app/.Main';
    },
    async ({ calls, device }) => {
      await assert.rejects(
        openAndroidApp(device, 'com.example.app', { signal: controller.signal }),
        (error) => error === canceled,
      );
      assert.equal(calls.length, 2);
    },
  );
});
