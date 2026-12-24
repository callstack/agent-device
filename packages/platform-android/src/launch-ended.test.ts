import { expect, test } from 'vitest';
import { withFakeAdb } from './__tests__/test-utils/fake-adb.ts';
import { readAndroidLaunchEnded } from './launch-ended.ts';

type ExitRecord = { at: string; pid: number; user: number; process: string; reason: string };

const CRASH: ExitRecord = {
  at: '2026-01-02 09:00:08.500',
  pid: 4242,
  user: 0,
  process: 'com.example.app',
  reason: '4 (APP CRASH(EXCEPTION))',
};
/** `ApplicationExitInfo.dump` of Android 13 to 15. */
function exitRecord({ at, pid, user, process, reason }: ExitRecord): string {
  const uid = user * 100_000 + 10_271;
  return (
    `          timestamp=${at} pid=${pid} realUid=${uid} packageUid=${uid} definingUid=${uid} user=${user}\n` +
    `          process=${process} reason=${reason} subreason=0 (UNKNOWN) status=0\n` +
    '          importance=100 pss=0.00 rss=0.00 description=crash state=empty trace=null\n'
  );
}

/** `ApplicationExitInfo.dump` of android-11.0.0_r1. */
const ANDROID_11_RECORD = `          timestamp=2026-01-02 09:00:08.500
          pid=4242
          realUid=10271
          packageUid=10271
          definingUid=10271
          user=0
          process=com.example.app
          reason=4 (APP CRASH(EXCEPTION))
          status=0
          importance=100
          pss=0.00
          rss=0.00
          description=crash
          state=empty
          trace=null
`;

type DeviceState = {
  records?: readonly string[];
  /** `UID PID` of the processes besides init. */
  alive?: string;
};

function exitAnswer({ records = [exitRecord(CRASH)], alive = '' }: DeviceState): string {
  const exits = records
    .map((record, index) => `        ApplicationExitInfo #${index}:\n${record}`)
    .join('');
  return (
    '2026-01-02 09:00:10.000\n0\n' +
    `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)\n  package: com.example.app\n${exits}\n` +
    `@processes\n  UID   PID\n    0     1\n${alive}\n@end\n`
  );
}

async function launchEnded(state: DeviceState, answer = exitAnswer(state)): Promise<boolean> {
  return await withFakeAdb(
    () => answer,
    async ({ device }) => {
      // Three seconds before the read, so 09:00:07 on the device.
      const launch = {
        packageName: 'com.example.app',
        launchedAtMs: performance.now() - 3_000,
      };
      return await readAndroidLaunchEnded(device, launch, new AbortController().signal);
    },
  );
}

const recoverable = exitRecord({ ...CRASH, reason: '5 (APP CRASH(NATIVE))' }).replace(
  'description=crash',
  'description=recoverable_crash',
);
const crashed = (change: Partial<ExitRecord>) => [exitRecord({ ...CRASH, ...change })];

test.each<[string, DeviceState]>([
  ['a crash', {}],
  ['a crash on Android 11', { records: [ANDROID_11_RECORD] }],
  ['a crash after a recoverable fault', { records: [recoverable, exitRecord(CRASH)] }],
  ['an exit by the app', { records: crashed({ reason: '1 (EXIT_SELF)' }) }],
  ['a crash of an app with a custom process name', { records: crashed({ process: 'app.main' }) }],
  [
    'a crash next to a record of another user',
    { records: [...crashed({ user: 10, reason: '10 (USER REQUESTED)' }), exitRecord(CRASH)] },
  ],
])('%s ends the launch', async (_label, state) => {
  await expect(launchEnded(state)).resolves.toBe(true);
});

test.each<[string, DeviceState]>([
  ['an app that never started', { records: [] }],
  ['the force-stop of a relaunch', { records: crashed({ reason: '10 (USER REQUESTED)' }) }],
  ['a crash before this launch', { records: crashed({ at: '2026-01-02 09:00:06.400' }) }],
  ['a record from the future', { records: crashed({ at: '2026-01-02 09:00:10.001' }) }],
  ['a crash of another user', { records: crashed({ user: 10 }) }],
  ['a recoverable native fault', { records: [recoverable] }],
  ['a crash record of a process that still runs', { alive: '10271 4242' }],
  ['an app that restarted', { alive: '10271 4300' }],
  ['an incomplete record', { records: ['          timestamp=2026-01-02 09:00:08.500\n'] }],
])('%s does not end the launch', async (_label, state) => {
  await expect(launchEnded(state)).resolves.toBe(false);
});

test('a partial read or a process list without init proves nothing', async () => {
  await expect(launchEnded({}, exitAnswer({}).replace('@end\n', ''))).resolves.toBe(false);
  await expect(launchEnded({}, exitAnswer({}).replace('    0     1\n', ''))).resolves.toBe(false);
});
