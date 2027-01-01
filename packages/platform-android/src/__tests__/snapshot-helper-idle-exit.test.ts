import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'vitest';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { snapshotAndroid } from '../snapshot.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { captureAndroidSnapshotWithHelperSession } from '../snapshot-helper-session.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  createSessionProvider,
  type FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  currentInstallCheck,
} from './test-utils/android-snapshot-helper.ts';
import { mkdtempForTest } from './test-utils/tmp-dir.ts';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(() => resetAndroidSnapshotHelperSessions());

type ExitEvent = {
  phase?: string;
  level?: string;
  data?: { instrumentation?: { sessionEndReason?: string } };
};

/** Captures, ends the helper with `endReason`, and captures again in the same request log. */
async function captureAfterHelperEnd(endReason: string) {
  const logPath = path.join(await mkdtempForTest('android-helper-idle-exit-'), 'diag.ndjson');
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const provider = createSessionProvider({ calls: [], processes, spawnArgs });
  const capture = async () =>
    await captureAndroidSnapshotWithHelperSession(
      { adb: provider.exec, adbProvider: provider, deviceKey: 'android:emulator-5554' },
      currentInstallCheck(),
    );
  const next = await withDiagnosticsScope(
    { debug: true, logPath, command: 'snapshot' },
    async () => {
      assert.ok(await capture());
      const helper = processes[0]!;
      helper.stdout.write(
        `INSTRUMENTATION_RESULT: sessionEnded=true\nINSTRUMENTATION_RESULT: sessionEndReason=${endReason}\nINSTRUMENTATION_CODE: 0\n`,
      );
      await new Promise((resolve) => setImmediate(resolve));
      helper.emitExit(0, null);
      return await capture();
    },
  );
  const events = (await fs.readFile(logPath, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ExitEvent);
  const exited = events.find((event) => event.phase === 'android_snapshot_helper_session_exited');
  return { next, exited, starts: spawnArgs.length };
}

test.each([
  { endReason: 'idle', level: 'info', recorded: 'idle' },
  { endReason: 'interrupted', level: 'warn', recorded: undefined },
])(
  'a helper that ended with $endReason is replaced by the next capture and logged as $level',
  async ({ endReason, level, recorded }) => {
    const { next, exited, starts } = await captureAfterHelperEnd(endReason);

    assert.equal(next?.metadata.sessionReused, false);
    assert.equal(starts, 2, 'the next capture starts a session at once, without a backoff');
    assert.equal(exited?.level, level);
    assert.equal(exited?.data?.instrumentation?.sessionEndReason, recorded);
  },
);

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

// The helper closes its socket before its process ends, so a read can still find the session ready.
test.each([
  { read: 'a session read', options: { helperSessionScope: 'daemon-session' } },
  { read: 'a one-off command read', options: { helperSessionScope: 'command' } },
  {
    read: 'a launch observation',
    options: { helperSessionScope: 'daemon-session', transient: { settleBy: Date.now() + 60_000 } },
  },
] as const)('$read sent as the helper ends is still answered', async ({ options }) => {
  const servers: net.Server[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const provider = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes: [],
    servers,
    oneShotXml: '<hierarchy><node text="one-shot" bounds="[0,0][10,10]" /></hierarchy>',
  });
  const helper = {
    helperAdb: provider,
    helperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  };
  await snapshotAndroid(device, { ...helper, helperSessionScope: 'daemon-session' });
  await new Promise((resolve) => servers[0]!.close(resolve));

  const answered = await snapshotAndroid(device, { ...helper, ...options });

  assert.ok(answered.nodes.length > 0);
});
