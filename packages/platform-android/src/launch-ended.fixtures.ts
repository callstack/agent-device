export type ExitRecord = { at: string; pid: number; user: number; process: string; reason: string };

/** A crash 1.5 seconds before the device clock of {@link exitAnswer}. */
export const CRASH: ExitRecord = {
  at: '2026-01-02 09:00:08.500',
  pid: 4242,
  user: 0,
  process: 'com.example.app',
  reason: '4 (APP CRASH(EXCEPTION))',
};

/** `ApplicationExitInfo.dump` of Android 13 to 15. */
export function exitRecord(change: Partial<ExitRecord> = {}): string {
  const { at, pid, user, process, reason } = { ...CRASH, ...change };
  const uid = user * 100_000 + 10_271;
  return (
    `          timestamp=${at} pid=${pid} realUid=${uid} packageUid=${uid} definingUid=${uid} user=${user}\n` +
    `          process=${process} reason=${reason} subreason=0 (UNKNOWN) status=0\n` +
    '          importance=100 pss=0.00 rss=0.00 description=crash state=empty trace=null\n'
  );
}

export type ExitAnswer = {
  records?: readonly string[];
  /** `UID PID` of the processes besides init. */
  alive?: string;
};

/** The exit read at 09:00:10 on the device. */
export function exitAnswer({ records = [exitRecord()], alive = '' }: ExitAnswer = {}): string {
  const exits = records
    .map((record, index) => `        ApplicationExitInfo #${index}:\n${record}`)
    .join('');
  return (
    '2026-01-02 09:00:10.000\n0\n' +
    `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)\n  package: com.example.app\n${exits}\n` +
    `@processes\n  UID   PID\n    0     1\n${alive}\n@end\n`
  );
}

type ProcessState = { pid?: number; name?: string; dialog?: string };

/** `ProcessRecord.dump` of Android 15 for one process, less the lines no read looks at. */
export function processAnswer({
  pid = 4242,
  name = 'com.example.app',
  dialog = 'com.android.server.am.AppErrorDialog',
}: ProcessState = {}): string {
  return (
    'ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n' +
    `  *APP* UID 10271 ProcessRecord{34582dc ${pid}:${name}/u0a271}\n    user #0 uid=10271 gids={50271}\n` +
    (dialog && `     mCrashing=true [${dialog}@fa3774f] mNotResponding=false null bad=false\n`)
  );
}

/** The exit read while the system holds the crashed process for its dialog. */
export const HELD_CRASH = exitAnswer({ alive: '10271 4242' });
