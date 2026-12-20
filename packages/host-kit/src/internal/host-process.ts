import fs from 'node:fs';
import type { ExecOptions, ExecResult } from './exec.ts';
import {
  classifyProcessIdentityReadFailure,
  ERRNO_CODE,
  hostPlatform,
  runCmd,
  runCmdSync,
  withoutCommandExecutorOverride,
} from './exec.ts';
import type {
  DarwinIdentityObserver,
  DarwinIdentityReader,
  GracefulStopSignal,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  IdentityReadRequest,
  ListHostProcessesOptions,
  ProcessIdentityReadRefusalObserver,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
  ReadProcessIdentityOptions,
  SignalStageProof,
  WindowsProcessRow,
} from './host-process-types.ts';
import type { ReasonTable } from '@agent-device/kernel/errors';

// The lazily loaded darwin reader registers itself here; while the slot is empty the process table answers every read.
let darwinReader: DarwinIdentityReader | undefined;
export function setDarwinIdentityReader(reader: DarwinIdentityReader | undefined) {
  darwinReader = reader;
}
export function currentDarwinIdentityObserver(): DarwinIdentityObserver | undefined {
  return darwinReader?.currentDarwinIdentityObserver();
}
export function listHostProcessIdentities(): readonly HostProcessInfo[] | null {
  return darwinReader?.listHostProcessIdentities() ?? null;
}

/**
 * Why a confirmed stop left the process alone. The verdict travels to the caller and, through
 * {@link confirmedProcessStopDetails}, into `error.details.reason`.
 */
export const PROCESS_STOP_REASONS = {
  // The host refused the signal, usually because another user owns the process.
  signalFailed: { reason: 'signal-failed' },
  // SIGKILL was sent and nothing proved the process exited within the budget it was given.
  exitTimeout: { reason: 'exit-timeout' },
  // Nothing confirmed the pid names the recorded process, so signalling it was refused.
  identityUnverified: { reason: 'identity-unverified' },
} as const satisfies ReasonTable<'process stop'>;

/** One {@link PROCESS_STOP_REASONS} spelling. */
export type ProcessStopReason =
  (typeof PROCESS_STOP_REASONS)[keyof typeof PROCESS_STOP_REASONS]['reason'];

// The three verdict spellings, bound so a rule reads one name per verdict.
const SIGNAL_FAILED = PROCESS_STOP_REASONS.signalFailed.reason;
const EXIT_TIMEOUT = PROCESS_STOP_REASONS.exitTimeout.reason;
const IDENTITY_UNVERIFIED = PROCESS_STOP_REASONS.identityUnverified.reason;

const PS_TIMEOUT_MS = 1_000;
// Every POSIX probe runs the first of these that exists, never a PATH lookup, so a hostile PATH
// cannot substitute another `ps`. NixOS keeps procps only in its root-owned system profile. With
// neither present, `/bin/ps` runs and fails closed. Windows hosts take the CIM query instead.
const HOST_PS_COMMANDS = ['/bin/ps', '/run/current-system/sw/bin/ps'] as const;
// PowerShell pays a fixed startup cost before the CIM query runs, so every Windows
// process-table read gets at least this budget instead of the `ps` one. A filtered CIM
// query took up to 5.83 s on Windows 11 (#5608); Node arms no timer past its maximum.
const WINDOWS_PS_TIMEOUT_MS = 2_000;
const WINDOWS_IDENTITY_TIMEOUT_MS = 8_000;
const NODE_TIMER_MAX_DELAY_MS = 2_147_483_647;
const WINDOWS_PROCESS_TOOL = 'powershell.exe';
const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

function hostPsCommand(): string {
  for (const candidate of HOST_PS_COMMANDS) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return HOST_PS_COMMANDS[0];
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Off-loop ownership read for answers that decide a signal; see {@link readProcessIdentities}. */
export async function readProcessIdentityFacts(
  pid: number,
  options?: IdentityReadRequest,
): Promise<HostProcessIdentityFacts> {
  return (await readProcessIdentities([pid], options)).get(pid) ?? UNANSWERED_IDENTITY;
}

const UNANSWERED_IDENTITY: HostProcessIdentityFacts = Object.freeze({
  startTime: null,
  command: null,
  zombie: null,
});

/** What the host says about each pid named, off the event loop. Unanswered pids map to all-`null` facts: unknown evidence, never absence. Nothing is cached across reads but this process's own identity; a pid can change hands between two reads. */
export async function readProcessIdentities(
  pids: Iterable<number>,
  request?: IdentityReadRequest,
): Promise<ReadonlyMap<number, HostProcessIdentityFacts>> {
  const selected = uniquePositivePids(pids);
  const facts = new Map<number, HostProcessIdentityFacts>();
  if (selected.length === 0) return facts;
  // What a host says about a pid is never a toolchain command to route elsewhere.
  const rows = await withoutCommandExecutorOverride(() =>
    readProcessIdentityRows(
      selected,
      typeof request === 'number' ? { timeoutMs: request } : request,
    ),
  );
  for (const pid of selected) facts.set(pid, rows.get(pid) ?? UNANSWERED_IDENTITY);
  return facts;
}

async function readProcessIdentityRows(
  pids: readonly number[],
  budget?: ReadProcessIdentityOptions,
): Promise<ReadonlyMap<number, HostProcessIdentityFacts>> {
  if (isWindowsHostPlatform()) {
    const rows = await readWindowsProcessRowsAsync(pids, budget);
    // A terminated Windows process leaves the CIM table rather than lingering unreaped.
    return new Map(
      rows.map((row) => [
        row.pid,
        { startTime: row.startTime, command: row.command, zombie: false },
      ]),
    );
  }
  const observed = darwinReader?.observedDarwinIdentityRows(pids);
  if (observed !== undefined) return observed;
  const psTimeoutMs = budget?.timeoutMs ?? PS_TIMEOUT_MS;
  const [identityRows, commandRows] = await Promise.all([
    readPosixIdentityRowsAsync(pids, psTimeoutMs),
    runHostPsAsync(HOST_PROCESS_COMMAND_PS_ARGS(pids), psTimeoutMs, parseHostProcessCommandRows),
  ]);
  const identities = new Map(identityRows.map((row) => [row.pid, row]));
  const commands = new Map(commandRows.map((row) => [row.pid, row.command]));
  const facts = new Map<number, HostProcessIdentityFacts>();
  for (const pid of pids) {
    const identity = identities.get(pid);
    const command = commands.get(pid) ?? null;
    if (!identity && command === null) continue;
    facts.set(pid, {
      startTime: identity?.startTime ?? null,
      command,
      zombie: identity ? identity.state.startsWith('Z') : null,
    });
  }
  return facts;
}

async function runHostPsAsync<Row>(
  args: string[],
  timeoutMs: number,
  parse: (stdout: string) => Row[],
): Promise<Row[]> {
  try {
    const result = await runCmd(hostPsCommand(), args, hostPsOptions(timeoutMs));
    return result.exitCode !== 0 ? [] : parse(result.stdout);
  } catch {
    // A failed ps read is unknown evidence; callers remain fail-closed.
    return [];
  }
}

const HOST_PROCESS_COMMAND_PS_ARGS = (pids: readonly number[]): string[] => [
  '-p',
  pids.join(','),
  '-o',
  'pid=,command=',
];

function parseHostProcessCommandRows(stdout: string): Array<{ pid: number; command: string }> {
  return parseProcessTableRows(stdout, /^\s*(\d+)()\s+(.+?)\s*$/, (match, pid) => ({
    pid,
    command: match[3]!,
  }));
}

/** State and start token from one `/proc/<pid>/stat` read, so a reused pid cannot mix lifetimes. */
function readLinuxProcessStat(pid: number): HostProcessIdentityObservation | null {
  if (process.platform !== 'linux') return null;
  try {
    const bootId = fs.readFileSync(LINUX_BOOT_ID_PATH, 'utf8');
    return parseLinuxProcessStat(bootId, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

/** {@link readLinuxProcessStat} off the event loop. */
async function readLinuxProcessStatAsync(
  pid: number,
): Promise<HostProcessIdentityObservation | null> {
  if (process.platform !== 'linux') return null;
  try {
    const bootId = await fs.promises.readFile(LINUX_BOOT_ID_PATH, 'utf8');
    return parseLinuxProcessStat(bootId, await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

function parseLinuxProcessStat(
  bootIdText: string,
  stat: string,
): HostProcessIdentityObservation | null {
  const bootId = bootIdText.trim();
  // comm can contain spaces and closing parentheses; field 3 follows the last one.
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const startTime = fields[19];
  if (!bootId || !state || !startTime || !/^\d+$/.test(startTime)) return null;
  return { state, startTime: `linux:${bootId}:${startTime}` };
}

/** `ps` renders `lstart` and argv in the caller's locale and zone, and a daemon inherits its client's. Every host `ps` read pins both, so an identity one daemon recorded reads the same in the next. */
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C.UTF-8', TZ: 'UTC' };

function hostPsOptions(timeoutMs: number): ExecOptions {
  return { allowFailure: true, timeoutMs, envOverrides: PS_ENV };
}

const PS_LSTART = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const PS_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** The start token of a pinned `lstart` read: `posix:<epochMs>`, parsed as UTC. An unreadable rendering is unknown evidence. */
function posixStartTimeToken(lstart: string): string | null {
  const match = PS_LSTART.exec(lstart.trim());
  const month = match ? PS_MONTHS.indexOf(match[1]!) : -1;
  if (!match || month < 0) return null;
  const [day, hour, minute, second, year] = match.slice(2).map(Number);
  const token = `posix:${Date.UTC(year!, month, day, hour, minute, second)}`;
  return startTimeTokenSource(token) === 'posix' ? token : null;
}

/** The last instant the four-digit-year `lstart` rendering can name: 9999-12-31T23:59:59Z. */
const POSIX_TOKEN_MAX_EPOCH_MS = 253_402_300_799_000;

/** The source of a `macos:` start token: whole-second start and microsecond remainder; the addon writes seconds as a signed int64 and never zero. */
export function macosStartTimeTokenSource(value: string): 'macos' | undefined {
  const seconds = /^macos:([1-9]\d{0,18}):(0|[1-9]\d{0,5})$/.exec(value)?.[1];
  return seconds !== undefined && BigInt(seconds) <= 9223372036854775807n ? 'macos' : undefined;
}

/** The source of a start token. A value has one only in the form a read writes it. */
function startTimeTokenSource(value: string): 'linux' | 'macos' | 'posix' | 'windows' | undefined {
  // A linux token is its boot id and clock ticks; a malformed value proves nothing, like a raw rendering.
  if (/^linux:[^:]+:\d+$/.test(value)) return 'linux';
  if (value.startsWith('macos:')) return macosStartTimeTokenSource(value);
  const epochMs = /^posix:(0|[1-9]\d*000)$/.exec(value)?.[1];
  if (epochMs !== undefined && Number(epochMs) <= POSIX_TOKEN_MAX_EPOCH_MS) return 'posix';
  return /^\d{21}$/.test(value) ? 'windows' : undefined;
}

/** Positive proof of different lifetimes: two tokens from one source that differ. Unreadable, cross-source, malformed and raw `ps` strings prove nothing. */
export function processStartTimesDiffer(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  const source = startTimeTokenSource(left);
  return source !== undefined && source === startTimeTokenSource(right) && left !== right;
}

export function readProcessStartTime(
  pid: number,
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null {
  if (isWindowsHostPlatform()) return readWindowsProcessRow(pid)?.startTime ?? null;
  return readPosixProcessField(pid, 'lstart=', onRefusal);
}

/** Check the supplied start time before returning a command. Windows supplies both in one row; a refused read answers nothing and reports its refusal. */
export function readProcessCommand(
  pid: number,
  expectedStartTime?: string,
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null {
  if (isWindowsHostPlatform()) {
    const row = readWindowsProcessRow(pid);
    if (expectedStartTime !== undefined && row?.startTime !== expectedStartTime) return null;
    return row?.command ?? null;
  }
  // ONE observation validates the recorded birth and answers the command it carried; unbound, the table's two.
  const observed = darwinReader?.observedDarwinField(pid, 'command=', onRefusal, expectedStartTime);
  if (observed !== undefined) return observed;
  if (
    expectedStartTime !== undefined &&
    readProcessStartTime(pid, onRefusal) !== expectedStartTime
  ) {
    return null;
  }
  return readPosixProcessField(pid, 'command=', onRefusal);
}

// A terminated Windows process leaves the CIM table, so no live pid there is a zombie: exit proof stays liveness-and-lifetime.
export function isProcessZombie(pid: number): boolean {
  if (isWindowsHostPlatform()) return false;
  return readPosixProcessField(pid, 'state=')?.startsWith('Z') ?? false;
}

/** One blocking snapshot; unanswered pids are unknown, never absence. Use the async variant from waiting paths. */
export function readHostProcessIdentityObservations(
  pids: Iterable<number>,
): ReadonlyMap<number, HostProcessIdentityObservation> {
  const selected = uniquePositivePids(pids);
  const observed = darwinReader?.observedDarwinIdentityObservations(selected);
  if (observed !== undefined) return observed;
  const stats = selected.map((pid) => readLinuxProcessStat(pid));
  const { rows, unread } = splitByLinuxStat(selected, stats);
  if (unread.length > 0) rows.push(...readHostProcessIdentityRowsSync(unread));
  return identityObservations(rows);
}

/** {@link readHostProcessIdentityObservations} off the event loop. */
export async function readHostProcessIdentityObservationsAsync(
  pids: Iterable<number>,
): Promise<ReadonlyMap<number, HostProcessIdentityObservation>> {
  const selected = uniquePositivePids(pids);
  const observed = darwinReader?.observedDarwinIdentityObservations(selected);
  if (observed !== undefined) return observed;
  const stats = await Promise.all(selected.map((pid) => readLinuxProcessStatAsync(pid)));
  const { rows, unread } = splitByLinuxStat(selected, stats);
  if (unread.length === 0) return identityObservations(rows);
  // A host's answer about a pid is never a toolchain command, so this query leaves the executor scope.
  const listed = await withoutCommandExecutorOverride(() =>
    readHostProcessIdentityRowsAsync(unread),
  );
  return identityObservations([...rows, ...listed]);
}

/** Linux answers from `/proc`; only the pids left `unread` need the process tool. */
function splitByLinuxStat(
  pids: readonly number[],
  stats: readonly (HostProcessIdentityObservation | null)[],
) {
  const rows: HostProcessIdentityRow[] = pids.flatMap((pid, index) =>
    stats[index] ? [{ pid, ...stats[index] }] : [],
  );
  return { rows, unread: pids.filter((_, index) => !stats[index]) };
}

function identityObservations(rows: readonly HostProcessIdentityRow[]) {
  return new Map<number, HostProcessIdentityObservation>(
    rows.map(({ pid, state, startTime }) => [pid, { state, startTime }]),
  );
}

type HostProcessIdentityRow = Readonly<{ pid: number; state: string; startTime: string }>;

const HOST_PROCESS_IDENTITY_PS_ARGS = (pids: readonly number[]): string[] => [
  '-p',
  pids.join(','),
  '-o',
  'pid=,state=,lstart=',
];

function readHostProcessIdentityRowsSync(
  pids: readonly number[],
): readonly HostProcessIdentityRow[] {
  if (isWindowsHostPlatform()) {
    return windowsProcessIdentityRows(readWindowsProcessRows(pids));
  }
  try {
    const args = HOST_PROCESS_IDENTITY_PS_ARGS(pids);
    const result = runCmdSync(hostPsCommand(), args, hostPsOptions(PS_TIMEOUT_MS));
    if (result.exitCode !== 0) return [];
    return parsePsIdentityRows(result.stdout).flatMap((row) =>
      identityRows(row, readLinuxProcessStat(row.pid)),
    );
  } catch {
    // A failed ps snapshot is unknown evidence; callers remain fail-closed.
    return [];
  }
}

async function readHostProcessIdentityRowsAsync(
  pids: readonly number[],
): Promise<readonly HostProcessIdentityRow[]> {
  if (isWindowsHostPlatform()) {
    return windowsProcessIdentityRows(await readWindowsProcessRowsAsync(pids));
  }
  return await readPosixIdentityRowsAsync(pids, PS_TIMEOUT_MS);
}

async function readPosixIdentityRowsAsync(
  pids: readonly number[],
  timeoutMs: number,
): Promise<HostProcessIdentityRow[]> {
  const args = HOST_PROCESS_IDENTITY_PS_ARGS(pids);
  const listed = await runHostPsAsync(args, timeoutMs, parsePsIdentityRows);
  const rows = await Promise.all(
    listed.map(async (row) => identityRows(row, await readLinuxProcessStatAsync(row.pid))),
  );
  return rows.flat();
}

type PsIdentityRow = Readonly<{ pid: number; state: string; lstart: string }>;

function parsePsIdentityRows(stdout: string): PsIdentityRow[] {
  return parseProcessTableRows(stdout, /^\s*(\d+)()\s+(\S+)\s+(.+?)\s*$/, (match, pid) => ({
    pid,
    state: match[3]!,
    lstart: match[4]!,
  }));
}

/**
 * One `/proc` read gives both facts, else the `ps` row does. An ownership read reads `/proc` first
 * here; a snapshot retries here, so a brief failure still ends in the recorded `linux:` token form.
 */
function identityRows(
  { pid, state, lstart }: PsIdentityRow,
  linux: HostProcessIdentityObservation | null,
): HostProcessIdentityRow[] {
  if (linux) return [{ pid, ...linux }];
  const startTime = posixStartTimeToken(lstart);
  return startTime === null ? [] : [{ pid, state, startTime }];
}

function windowsProcessIdentityRows(
  rows: readonly WindowsProcessRow[],
): readonly HostProcessIdentityRow[] {
  return rows.flatMap((row) =>
    // A terminated Windows process leaves the CIM table rather than lingering in it unreaped,
    // so no live row can be a zombie: exit proof stays liveness-and-lifetime.
    row.startTime === null ? [] : [{ pid: row.pid, state: 'R', startTime: row.startTime }],
  );
}

type HostProcessField = 'lstart=' | 'command=' | 'state=';

function readPosixProcessField(
  pid: number,
  field: HostProcessField,
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (field === 'lstart=') {
    const token = readLinuxProcessStat(pid)?.startTime;
    if (token !== undefined) return token;
  }
  const observed = darwinReader?.observedDarwinField(pid, field, onRefusal);
  if (observed !== undefined) return observed;
  const tool = hostPsCommand();
  try {
    const args = ['-p', String(pid), '-o', field];
    const value = processFieldValue(runCmdSync(tool, args, hostPsOptions(PS_TIMEOUT_MS)));
    return field === 'lstart=' && value !== null ? posixStartTimeToken(value) : value;
  } catch (error) {
    const refusal = classifyProcessIdentityReadFailure(error, tool);
    if (refusal !== undefined) onRefusal?.(refusal);
    return null;
  }
}

function processFieldValue(result: ExecResult): string | null {
  if (result.exitCode !== 0) return null;
  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

/** Walks process-table stdout, keeping rows whose first groups are a positive pid (and optional ppid). */
function parseProcessTableRows<T>(
  stdout: string,
  rowPattern: RegExp,
  build: (match: RegExpExecArray, pid: number, ppid: number | undefined) => T,
): T[] {
  const rows: T[] = [];
  for (const line of stdout.replace(/^\uFEFF/, '').split('\n')) {
    const match = rowPattern.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const ppid = Number.parseInt(match[2]!, 10);
    rows.push(build(match, pid, Number.isInteger(ppid) && ppid > 0 ? ppid : undefined));
  }
  return rows;
}

export function parseHostProcessList(stdout: string): HostProcessInfo[] {
  return parseProcessTableRows(stdout, /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/, (match, pid, ppid) => ({
    pid,
    ppid,
    command: match[3]!,
  }));
}

/* Windows branch (#3291): no `ps`; one CIM query gives CreationDate (PID-reuse proof) and
   CommandLine (daemon-identity match), and a terminated process leaves the table, so no live
   row is a zombie. A failed query is unknown evidence, exactly like a failed `ps`. */

const isWindowsHostPlatform = (): boolean => hostPlatform() === 'win32';

// Rows are `pid|ppid|creation|command`. The creation stamp is formatted with
// the invariant culture, so the value recorded in daemon.json compares equal
// on every read of the same process lifetime regardless of host locale. The
// row rule is that a null field prints empty and never raises: the CIM table
// carries rows without a CreationDate (the System Idle Process), and a
// terminating error mid-pipeline would exit 1 and blank the whole snapshot
// instead of that one row. Newlines inside a command line are flattened so
// one process is one row; the command may still contain `|`, which only ever
// lands in the final capture group.
const WINDOWS_PROCESS_ROW_BODY =
  ' | ForEach-Object {' +
  ' $birth = if ($_.CreationDate) {' +
  " $_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmssfffffff'," +
  ' [System.Globalization.CultureInfo]::InvariantCulture)' +
  " } else { '' };" +
  " '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $birth," +
  String.raw` ($_.CommandLine -replace '[\r\n]+', ' ') }`;

function windowsProcessQueryArgs(pids: readonly number[]): string[] {
  const source =
    pids.length > 0
      ? `Get-CimInstance -ClassName Win32_Process -Filter '${pids
          .map((pid) => `ProcessId=${pid}`)
          .join(' OR ')}'`
      : 'Get-CimInstance -ClassName Win32_Process';
  // PowerShell writes redirected stdout in the OEM console code page, which would
  // mojibake any non-ASCII command line the identity check later compares
  // byte-for-byte; the console is pinned to UTF-8 so the pipe matches the
  // UTF-8 decode Node applies.
  const command = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${source}${WINDOWS_PROCESS_ROW_BODY}`;
  return ['-NoProfile', '-NonInteractive', '-Command', command];
}

function parseWindowsProcessRows(stdout: string): WindowsProcessRow[] {
  return parseProcessTableRows(
    stdout,
    /^(\d+)\|(\d+)\|([^|]*)\|(.*)\r?$/,
    (match, pid, ppid): WindowsProcessRow => ({
      pid,
      ...(ppid !== undefined ? { ppid } : {}),
      startTime: match[3]!.length > 0 ? match[3]! : null,
      command: match[4]!.length > 0 ? match[4]! : null,
    }),
  );
}

function readWindowsProcessRows(pids: readonly number[]): WindowsProcessRow[] {
  try {
    const result = runCmdSync(WINDOWS_PROCESS_TOOL, windowsProcessQueryArgs(pids), {
      allowFailure: true,
      timeoutMs: WINDOWS_IDENTITY_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return [];
    return parseWindowsProcessRows(result.stdout);
  } catch {
    // A failed CIM snapshot is unknown evidence; callers remain fail-closed.
    return [];
  }
}

async function readWindowsProcessRowsAsync(
  pids: readonly number[],
  options?: ReadProcessIdentityOptions,
): Promise<WindowsProcessRow[]> {
  const { timeoutMs, signal } = options ?? {};
  try {
    const result = await runCmd(WINDOWS_PROCESS_TOOL, windowsProcessQueryArgs(pids), {
      allowFailure: true,
      timeoutMs: windowsBudgetMs(timeoutMs),
      ...(signal ? { signal } : {}),
    });
    if (result.exitCode !== 0) return [];
    return parseWindowsProcessRows(result.stdout);
  } catch {
    return [];
  }
}

function readWindowsProcessRow(pid: number): WindowsProcessRow | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return readWindowsProcessRows([pid]).find((candidate) => candidate.pid === pid);
}

// A budget past Node's timer maximum arms no timer; the representable delay bounds a query.
const windowsBudgetMs = (timeoutMs?: number): number =>
  Math.min(
    Math.max(timeoutMs ?? WINDOWS_IDENTITY_TIMEOUT_MS, WINDOWS_PS_TIMEOUT_MS),
    NODE_TIMER_MAX_DELAY_MS,
  );

async function listWindowsHostProcesses(
  options: ListHostProcessesOptions,
): Promise<HostProcessInfo[]> {
  const run = options.runCommand ?? runCmd;
  const result = await run(WINDOWS_PROCESS_TOOL, windowsProcessQueryArgs([]), {
    allowFailure: true,
    timeoutMs: windowsBudgetMs(options.timeoutMs),
    signal: options.signal,
  });
  if (result.exitCode !== 0) return [];
  return parseWindowsProcessRows(result.stdout).map((row) => ({
    pid: row.pid,
    ...(row.ppid !== undefined ? { ppid: row.ppid } : {}),
    command: row.command ?? '',
  }));
}

export async function listHostProcesses(
  options: ListHostProcessesOptions,
): Promise<HostProcessInfo[]> {
  if (isWindowsHostPlatform()) return await listWindowsHostProcesses(options);
  const result = await (options.runCommand ?? runCmd)(
    options.runCommand ? 'ps' : hostPsCommand(),
    ['-ax', '-o', 'pid=,ppid=,command='],
    { ...hostPsOptions(options.timeoutMs), signal: options.signal },
  );
  if (result.exitCode !== 0) return [];
  return parseHostProcessList(result.stdout);
}

export function expandProcessTree(
  rootPids: readonly number[],
  processes: readonly HostProcessInfo[],
): HostProcessInfo[] {
  const selected = new Set(uniquePositivePids(rootPids));
  let changed = true;
  while (changed) {
    changed = false;
    for (const processInfo of processes) {
      if (processInfo.ppid === undefined || !selected.has(processInfo.ppid)) continue;
      if (selected.has(processInfo.pid)) continue;
      selected.add(processInfo.pid);
      changed = true;
    }
  }
  return processes.filter((processInfo) => selected.has(processInfo.pid));
}

export function uniquePositivePids(
  values: Iterable<number>,
  options: { excludePid?: number } = {},
): number[] {
  return [...new Set(values)].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && pid !== options.excludePid,
  );
}

export function signalPidsBestEffort(
  pidsToSignal: readonly number[],
  signal: NodeJS.Signals,
): number {
  const pids = uniquePositivePids(pidsToSignal, { excludePid: process.pid });
  let signaled = 0;
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
      signaled += 1;
    } catch {
      // Process already exited or cannot be signaled; cleanup remains best-effort.
    }
  }
  return signaled;
}

export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  if (!isProcessAlive(pid)) return true;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await (await import('./retry.ts')).sleep(50);
    if (!isProcessAlive(pid)) return true;
  }
  return !isProcessAlive(pid);
}

type StopSignal = GracefulStopSignal | 'SIGKILL';

/**
 * The outcome of a stop that a caller may act on. A process tracked elsewhere (a state file, a
 * registration) may be forgotten only on `stopped`.
 *
 * - `stopped`: the host released the pid, or proved the pid now names a different process.
 *   `signal` is the last signal this stop sent before that proof, and is absent when the recorded
 *   process was already gone before anything was signaled. `reassigned` says the proof was a pid
 *   that now names a different process: the recorded process is gone, but nobody watched it leave.
 * - `retained` + `signal-failed`: `signal` was refused by `errno` while the process was there.
 *   `EPERM` usually means another owner holds it, and later signals are refused by the same check.
 * - `retained` + `exit-timeout`: SIGKILL was accepted and the process outlived its budget.
 * - `retained` + `identity-unverified`: no recorded claim could be confirmed against a readable fact,
 *   so nothing proves which process a signal would reach.
 */
export type ConfirmedProcessStop =
  | Readonly<{ status: 'stopped'; signal?: StopSignal; reassigned?: true }>
  | Readonly<{
      status: 'retained';
      reason: typeof SIGNAL_FAILED;
      signal: StopSignal;
      errno: string;
    }>
  | Readonly<{ status: 'retained'; reason: typeof EXIT_TIMEOUT; signal: 'SIGKILL' }>
  | Readonly<{ status: 'retained'; reason: typeof IDENTITY_UNVERIFIED }>;

/** The verdict keys a retained stop publishes as error `details`, and nothing else. */
export type ConfirmedProcessStopDetails = Readonly<{
  reason: Extract<ConfirmedProcessStop, { status: 'retained' }>['reason'];
  signal?: StopSignal;
  errno?: string;
  pid: number;
}>;

/**
 * Projects a retained verdict onto the keys a caller may publish. A caller adds its own artifact
 * paths beside these; a layer that forwards the verdict forwards only these, so an inner surface's
 * file paths and advice cannot ride along under an outer surface's message.
 */
export function confirmedProcessStopDetails(
  retained: Extract<ConfirmedProcessStop, { status: 'retained' }>,
  pid: number,
): ConfirmedProcessStopDetails {
  return {
    reason: retained.reason,
    signal: 'signal' in retained ? retained.signal : undefined,
    errno: retained.reason === SIGNAL_FAILED ? retained.errno : undefined,
    pid,
  };
}

/**
 * Names a pid the stop left alone. This is the one verdict that must not say the process is still
 * running: the host refused to describe it, so nothing was ever signaled to it.
 */
export function describeUnconfirmedProcessStop(pid: number, claimedAs: string): string {
  return `pid ${pid} could not be confirmed as ${claimedAs}, so no signal was sent to it`;
}

/** Which verdict a retained stop recorded, as it travels through untyped error `details`. */
type ConfirmedProcessStopReason = Extract<ConfirmedProcessStop, { status: 'retained' }>['reason'];

/**
 * Whether `reason` names a retained stop verdict. Forwarding gates on this rather than on error text,
 * so an unrelated failure's details cannot be forwarded as one.
 */
function isConfirmedProcessStopReason(value: unknown): value is ConfirmedProcessStopReason {
  return value === SIGNAL_FAILED || value === EXIT_TIMEOUT || value === IDENTITY_UNVERIFIED;
}

/**
 * The verdict a nested layer published, or nothing when the error carries no stop verdict. A wrapper
 * that flattens the inner message keeps the verdict in `details` and drops the inner surface's file
 * paths and advice, which describe a file the caller of the wrapper was not asked about.
 */
export function readConfirmedProcessStopDetails(
  details: Record<string, unknown> | undefined,
): ConfirmedProcessStopDetails | undefined {
  const reason = details?.reason;
  const pid = details?.pid;
  if (!isConfirmedProcessStopReason(reason) || typeof pid !== 'number') return undefined;
  const signal = details?.signal;
  const errno = details?.errno;
  return {
    reason,
    signal:
      signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL' ? signal : undefined,
    errno: reason === SIGNAL_FAILED && typeof errno === 'string' ? errno : undefined,
    pid,
  };
}

export function judgeProcessIdentity(
  expected: ProcessStopIdentity,
  facts: HostProcessIdentityFacts,
): ProcessIdentityVerdict {
  if (facts.zombie) return 'exited';
  const { startTime, matches } = expected;
  if (processStartTimesDiffer(startTime, facts.startTime)) return 'reassigned';
  const commandMatches = facts.command === null || !matches ? undefined : matches(facts.command);
  if (!startTime && commandMatches === false) return 'reassigned';
  if (!startTime && !matches) return 'unverified';
  const startTimeConfirmed = !startTime || facts.startTime === startTime;
  const commandConfirmed = !matches || commandMatches === true;
  return startTimeConfirmed && commandConfirmed ? 'ours' : 'unverified';
}

/**
 * The one TERM-then-KILL escalation in host-kit. Signals one process gracefully, waits the grace
 * period, re-proves identity, then sends SIGKILL, and proves which way the recorded process ended
 * so a caller only forgets one it watched leave. Every signal needs a host-confirmed identity
 * ({@link judgeProcessIdentity}): an unreadable identity before either signal retains rather than
 * signaling a process this caller cannot name. A refusal is not absence, so each stage waits.
 */
export async function stopProcessAndConfirmExit(
  target: ProcessStopTarget,
  budget: ProcessStopBudget,
): Promise<ConfirmedProcessStop> {
  // Stale or malformed process state must never aim a signal at the caller itself.
  if (target.pid === process.pid) throw new RangeError('Cannot stop the current process');
  const identity = await proveStopTargetIdentity(target);
  if (identity === 'released' || identity === 'exited') return { status: 'stopped' };
  if (identity === 'reassigned') return { status: 'stopped', reassigned: true };
  if (identity === 'unverified') return { status: 'retained', reason: IDENTITY_UNVERIFIED };
  const graceful = budget.gracefulSignal ?? 'SIGTERM';
  const term = await proveSignalStage(target, graceful, budget.termTimeoutMs);
  if (term.proof !== 'survived') return stageVerdict(term, graceful);
  const kill = await proveSignalStage(target, 'SIGKILL', budget.killTimeoutMs);
  if (kill.proof !== 'survived' && kill.proof !== 'unverified')
    return stageVerdict(kill, 'SIGKILL');
  return { status: 'retained', reason: EXIT_TIMEOUT, signal: 'SIGKILL' };
}

/** The verdict a signal stage settles on its own, before any further signal. */
function stageVerdict(
  stage: Exclude<SignalStageProof, { proof: 'survived' }>,
  signal: StopSignal,
): ConfirmedProcessStop {
  if (stage.proof === 'exited') return { status: 'stopped', signal };
  if (stage.proof === 'reassigned') return { status: 'stopped', signal, reassigned: true };
  // A refused graceful signal is the whole verdict: the host refuses SIGKILL by the same
  // permission check, so escalating would spend a second budget repeating it.
  if (stage.proof === 'refused') return retainedSignalFailure(signal, stage.errno);
  // The pid outlived the grace period and the host will not say what it is now.
  return { status: 'retained', reason: IDENTITY_UNVERIFIED };
}

/** Pre-signal identity proof: `released` when `kill(pid, 0)` fails, else {@link judgeProcessIdentity}. */
async function proveStopTargetIdentity(
  target: ProcessStopTarget,
): Promise<ProcessIdentityVerdict | 'released'> {
  if (!isStopPidLive(target.pid)) return 'released';
  return judgeProcessIdentity(target.identity, await readProcessIdentityFacts(target.pid));
}

function retainedSignalFailure(signal: StopSignal, errno: string): ConfirmedProcessStop {
  return { status: 'retained', reason: SIGNAL_FAILED, signal, errno };
}

/**
 * Sends one signal and waits its budget. A pid that outlives the budget is judged again, which is
 * also the identity proof the next signal needs: `kill(pid, 0)` cannot tell, because `EPERM` also
 * comes back for a zombie awaiting its parent, and on Windows for a process that exited while its
 * object still had handles.
 */
async function proveSignalStage(
  target: ProcessStopTarget,
  signal: StopSignal,
  timeoutMs: number,
): Promise<SignalStageProof> {
  const errno = signalProcessForStop(target.pid, signal);
  // `ESRCH` is absence; any other refusal still leaves a live pid worth waiting on, because the
  // owner may release it inside this budget, and a released pid is what the caller may forget.
  if (errno === 'ESRCH') return { proof: 'exited' };
  if (await waitForStopPidRelease(target.pid, timeoutMs)) return { proof: 'exited' };
  const verdict = await proveStopTargetIdentity(target);
  if (verdict === 'released' || verdict === 'exited') return { proof: 'exited' };
  if (verdict === 'reassigned') return { proof: 'reassigned' };
  if (errno !== undefined) return { proof: 'refused', errno };
  return { proof: verdict === 'unverified' ? 'unverified' : 'survived' };
}

const STOP_LIVENESS_POLL_MS = 50;

/**
 * Whether `kill(pid, 0)` finds the process. `isProcessAlive` reads every answer but `EPERM` as
 * absence, which suits a best-effort sweep and not a stop: here only `ESRCH` releases a pid, and an
 * answer that is not about the process at all must not become permission to forget it.
 */
function isStopPidLive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

async function waitForStopPidRelease(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isStopPidLive(pid)) return true;
    if (Date.now() >= deadline) return false;
    await (
      await import('./retry.ts')
    ).sleep(Math.min(STOP_LIVENESS_POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

/** The errno that refused the signal, or `undefined` when the host accepted it. */
function signalProcessForStop(pid: number, signal: StopSignal): string | undefined {
  // A non-positive pid is no process at all: `kill(0, …)` would address our own process group.
  if (!Number.isInteger(pid) || pid <= 0) return 'ESRCH';
  try {
    process.kill(pid, signal);
    return undefined;
  } catch (error) {
    // Only an errno classifies a stop outcome: Node's argument faults carry a `code` too, and one
    // reported as a refusal would invent a process for the caller to go and stop.
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && ERRNO_CODE.test(code)) return code;
    throw error;
  }
}

const SYSCTL_OPTIONS: ExecOptions = { allowFailure: true, timeoutMs: 1_000 };
const APPLE_SILICON_SYSCTL = ['-n', 'hw.optional.arm64'] as const;

let pendingHostCpuArch: Promise<string> | undefined;
let settledHostCpuArch: string | undefined;

/**
 * The machine's native CPU architecture in Apple naming (`arm64`, `x86_64`), which is what
 * simulators on a Mac run by default. Other CPUs keep Node's `process.arch` name. Resolved once
 * per process.
 */
export function readHostCpuArch(): Promise<string> {
  if (settledHostCpuArch !== undefined) return Promise.resolve(settledHostCpuArch);
  pendingHostCpuArch ??= resolveHostCpuArch(process.platform, process.arch).then(settleHostCpuArch);
  return pendingHostCpuArch;
}

/**
 * {@link readHostCpuArch} for a caller that cannot await. It shares the same per-process value,
 * resolving it with a blocking `sysctl` only when nothing has resolved it yet.
 */
export function readHostCpuArchSync(): string {
  return (
    settledHostCpuArch ??
    settleHostCpuArch(
      hostCpuArchName(process.platform === 'darwin' && isAppleSiliconMacSync(), process.arch),
    )
  );
}

function settleHostCpuArch(arch: string): string {
  settledHostCpuArch ??= arch;
  return settledHostCpuArch;
}

export async function resolveHostCpuArch(
  platform: NodeJS.Platform,
  nodeArch: string,
): Promise<string> {
  return hostCpuArchName(platform === 'darwin' && (await isAppleSiliconMac()), nodeArch);
}

function hostCpuArchName(appleSilicon: boolean, nodeArch: string): string {
  if (appleSilicon) return 'arm64';
  return nodeArch === 'x64' ? 'x86_64' : nodeArch;
}

// macOS: `hw.optional.arm64` is 1 on Apple silicon even inside a Rosetta-translated process,
// where `process.arch` reports x64; Intel Macs do not define the key.
async function isAppleSiliconMac(): Promise<boolean> {
  try {
    const result = await runCmd('/usr/sbin/sysctl', APPLE_SILICON_SYSCTL, SYSCTL_OPTIONS);
    return result.exitCode === 0 && result.stdout.trim() === '1';
  } catch {
    return false;
  }
}

function isAppleSiliconMacSync(): boolean {
  try {
    const result = runCmdSync('/usr/sbin/sysctl', APPLE_SILICON_SYSCTL, SYSCTL_OPTIONS);
    return result.exitCode === 0 && result.stdout.trim() === '1';
  } catch {
    return false;
  }
}
