import fs from 'node:fs';
import type { ExecOptions } from './exec.ts';
import {
  currentDarwinIdentityObserver,
  processStartTimesDiffer,
  runCmd,
  runCmdSync,
  startTimeTokenSource,
  withoutCommandExecutorOverride,
} from './exec.ts';
export {
  bindDarwinIdentityObserver,
  bindDaemonIdentityObserver,
  runWithDarwinIdentityScope,
} from './exec.ts';
import type {
  DarwinIdentity,
  DarwinIdentityObserver,
  GracefulStopSignal,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  IdentityReadRequest,
  ListHostProcessesOptions,
  PosixProcessFieldRead,
  ProcessIdentityReadFailure,
  ProcessIdentityReadFailureObserver,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
  ReadProcessIdentityOptions,
  WindowsProcessRow,
} from './host-process-types.ts';

export { processStartTimesDiffer } from './exec.ts';
import type { ReasonTable } from '@agent-device/kernel/errors';

export type {
  DarwinIdentity,
  DarwinIdentityObservation,
  DarwinIdentityObserver,
  GracefulStopSignal,
  HostEnvironmentSource,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  ListHostProcessesOptions,
  ProcessIdentityReadFailure,
  ProcessIdentityReadFailureObserver,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
} from './host-process-types.ts';

/** Why a confirmed stop left the process alone; the verdict travels to `error.details.reason`. */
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

const SIGNAL_FAILED = PROCESS_STOP_REASONS.signalFailed.reason;
const EXIT_TIMEOUT = PROCESS_STOP_REASONS.exitTimeout.reason;
const IDENTITY_UNVERIFIED = PROCESS_STOP_REASONS.identityUnverified.reason;

const PS_TIMEOUT_MS = 1_000;
// Every POSIX probe runs the first pinned path that exists, never a PATH lookup: a hostile PATH cannot substitute another `ps`.
const HOST_PS_COMMANDS = ['/bin/ps', '/run/current-system/sw/bin/ps'] as const;
// PowerShell pays a fixed startup cost before the CIM query, so Windows reads get this budget (#5608).
const WINDOWS_PS_TIMEOUT_MS = 2_000;
const WINDOWS_IDENTITY_TIMEOUT_MS = 8_000;
const NODE_TIMER_MAX_DELAY_MS = 2_147_483_647;
const WINDOWS_PROCESS_TOOL = 'powershell.exe';
const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

export function writeHostStderr(value: string): void {
  process.stderr.write(value);
}

export function hostNodeExecutablePath(): string {
  return process.execPath;
}

export function hostNodeVersion(): string {
  return process.version;
}

export const hostPlatform = (): NodeJS.Platform => process.platform;

export function hostProcessId(): number {
  return process.pid;
}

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
  return Number.isInteger(pid) && pid > 0 && probePidSignal(pid, 0);
}

export function isProcessGroupAlive(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && probePidSignal(-pid, 0);
}

/** `kill`'s liveness answer: only `EPERM` — a process this user may not signal — counts as alive. */
function probePidSignal(pid: number, signal: number): boolean {
  try {
    process.kill(pid, signal);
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

/** What the host says about each pid named, off the event loop. Unanswered pids map to all-`null` facts: unknown evidence, never absence. */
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
  if (isWindowsHostPlatform()) return readWindowsIdentityRows(pids, budget);
  if (darwinIdentityObserver()) return readObservedIdentityRows(pids);
  return readProcessTableIdentityRows(pids, budget);
}

async function readWindowsIdentityRows(
  pids: readonly number[],
  budget?: ReadProcessIdentityOptions,
): Promise<ReadonlyMap<number, HostProcessIdentityFacts>> {
  const rows = await readWindowsProcessRowsAsync(pids, budget);
  // A terminated Windows process leaves the CIM table rather than lingering unreaped.
  return new Map(
    rows.map((row) => [row.pid, { startTime: row.startTime, command: row.command, zombie: false }]),
  );
}

/** The bound reader answers each pid from the kernel; an unanswered pid stays unknown, never absent. */
function readObservedIdentityRows(
  pids: readonly number[],
): ReadonlyMap<number, HostProcessIdentityFacts> {
  const facts = new Map<number, HostProcessIdentityFacts>();
  for (const pid of pids) {
    const observed = readDarwinIdentity(pid);
    if (observed.outcome !== 'observed') continue;
    const { startTime, command } = observed;
    facts.set(pid, { startTime, command, zombie: observed.state.startsWith('Z') });
  }
  return facts;
}

async function readProcessTableIdentityRows(
  pids: readonly number[],
  budget?: ReadProcessIdentityOptions,
): Promise<ReadonlyMap<number, HostProcessIdentityFacts>> {
  const psTimeoutMs = budget?.timeoutMs ?? PS_TIMEOUT_MS;
  const [identityRows, commandRows] = await Promise.all([
    readPosixIdentityRowsAsync(pids, psTimeoutMs),
    runHostPsAsync(['-p', pids.join(','), '-o', 'pid=,command='], psTimeoutMs, (stdout) =>
      parseProcessTableRows(stdout, /^\s*(\d+)()\s+(.+?)\s*$/, (match, pid) => ({
        pid,
        command: match[3]!,
      })),
    ),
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
    return [];
  }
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

/** `ps` renders `lstart` and argv in the caller's locale and zone, so every host `ps` read pins `C.UTF-8` and UTC; a host without that locale renders in `C`. */
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C.UTF-8', TZ: 'UTC' };

function hostPsOptions(timeoutMs: number): ExecOptions {
  return { allowFailure: true, timeoutMs, envOverrides: PS_ENV };
}

const PS_LSTART = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const PS_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** The start token of a pinned `lstart` read: `posix:<epochMs>`, parsed as UTC, never in the reader's zone. */
function posixStartTimeToken(lstart: string): string | null {
  const match = PS_LSTART.exec(lstart.trim());
  const month = match ? PS_MONTHS.indexOf(match[1]!) : -1;
  if (!match || month < 0) return null;
  const [day, hour, minute, second, year] = match.slice(2).map(Number);
  const token = `posix:${Date.UTC(year!, month, day, hour, minute, second)}`;
  return startTimeTokenSource(token) === 'posix' ? token : null;
}

const darwinIdentityObserver = (): DarwinIdentityObserver | undefined =>
  hostPlatform() === 'darwin' ? currentDarwinIdentityObserver() : undefined;
/** One identity observation: the bound reader when one is installed, else the process table. An
 *  explicit budget only shortens the table read, never extends it. */
export function readDarwinIdentity(pid: number, timeoutMs?: number): DarwinIdentity {
  if (!Number.isInteger(pid) || pid <= 0) return { outcome: 'released' };
  const observer = darwinIdentityObserver();
  return observer ? observedIdentityFrom(observer, pid) : processTableIdentity(pid, timeoutMs);
}
function observedIdentityFrom(observer: DarwinIdentityObserver, pid: number): DarwinIdentity {
  const observed = observer.observe(pid);
  if (observed.status === 'found') {
    const startTime = `macos:${observed.birth}`;
    if (startTimeTokenSource(startTime) !== 'macos') return { outcome: 'unanswered' };
    if (!DARWIN_PROCESS_STATE.test(observed.state)) return { outcome: 'unanswered' };
    const refused = observed.commandOutcome === 'denied' || observed.commandOutcome === 'failed';
    const commandFailure = refused
      ? darwinOutcomeFailure('command', observed.commandOutcome, observed.commandErrno)
      : undefined;
    return {
      outcome: 'observed',
      state: observed.state,
      startTime,
      command: observed.command,
      ...(commandFailure ? { commandFailure } : {}),
    };
  }
  if (observed.status === 'released') return { outcome: 'released' };
  // A refusal keeps its exact errno; malformed, changed and gone stay unknown evidence.
  if (observed.status === 'denied' || observed.status === 'failed') {
    const failure = darwinOutcomeFailure('identity', observed.status, observed.errno);
    return { outcome: 'unanswered', failure };
  }
  return { outcome: 'unanswered' };
}
const DARWIN_PROCESS_STATE = /^[RSTZ]$/;
const PROCESS_TABLE_ROW =
  /^([IRSTUZ][sN<+XEVL]*)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/;
function processTableIdentity(pid: number, timeoutMs?: number): DarwinIdentity {
  const args = ['-p', String(pid), '-o', 'state=,lstart=,command='];
  let result;
  try {
    result = runCmdSync(hostPsCommand(), args, hostPsOptions(readBudget(timeoutMs)));
  } catch (error) {
    return { outcome: 'unanswered', failure: { error, tool: hostPsCommand() } };
  }
  const noRow = result.stdout === '' && result.stderr === '' && result.signal === undefined;
  if (result.exitCode !== 0) {
    // A run that answered nothing at all proves release; one that answered diagnostics or died on
    // a signal stays unknown and carries its evidence, so the reader that asked learns why.
    if (noRow) return { outcome: 'released' };
    return {
      outcome: 'unanswered',
      failure: { error: processTableExitFailure(result), tool: hostPsCommand() },
    };
  }
  // Documented states with modifiers: one row answers one lifetime; unknown stays unknown.
  const row = PROCESS_TABLE_ROW.exec(result.stdout.trim());
  const startTime = row === null ? null : posixStartTimeToken(row[2]!);
  if (row === null || startTime === null) return { outcome: 'unanswered' };
  return { outcome: 'observed', state: row[1]!, startTime, command: row[3] || null };
}
function darwinOutcomeFailure(op: string, out: string, errno: string): ProcessIdentityReadFailure {
  const error = new Error(`the ${op} read answered ${out}`);
  if (errno) Object.assign(error, { code: errno });
  return { error, tool: 'darwin-process-identity' };
}
/** The bounded pid/ppid listing for recording descendant discovery, from the installed plugin's one native read; `null` until one is registered. */
export const listHostProcessIdentities = (): readonly HostProcessInfo[] | null => {
  const observer = darwinIdentityObserver();
  if (!observer) return null;
  return observer.list().map(({ pid, ppid }) => ({ pid, ppid, command: '' }));
};

/** An explicit budget only shortens this read's own ceiling; it never extends it. */
function readBudget(timeoutMs: number | undefined): number {
  return timeoutMs === undefined ? PS_TIMEOUT_MS : Math.min(timeoutMs, PS_TIMEOUT_MS);
}

/**
 * The evidence of a ps run that exited without answering: its exit status or ending signal in the
 * message, and its diagnostics kept off the message, so no reader of the failure can surface raw
 * host output while the run still keeps what happened.
 */
function processTableExitFailure(result: {
  exitCode: number;
  signal?: string;
  stderr: string;
}): Error {
  const error = new Error(
    result.signal === undefined
      ? `the process-table read exited ${result.exitCode} without answering`
      : `the process-table read ended on signal ${result.signal}`,
  );
  Object.defineProperty(error, 'diagnostics', { value: result.stderr, enumerable: false });
  return error;
}

function readDarwinCommand(
  pid: number,
  expectedStartTime: string | undefined,
  onUnavailable?: ProcessIdentityReadFailureObserver,
): string | null {
  const observed = readDarwinIdentity(pid);
  if (observed.outcome === 'unanswered' && observed.failure) onUnavailable?.(observed.failure);
  if (observed.outcome !== 'observed') return null;
  if (expectedStartTime !== undefined && observed.startTime !== expectedStartTime) return null;
  if (observed.commandFailure) onUnavailable?.(observed.commandFailure);
  return observed.command;
}

/** The start time, and with `onUnavailable` the failure of a read that did not answer. Darwin answers from the registered observer when one is installed, else the process table. */
export function readProcessStartTime(
  pid: number,
  onUnavailable?: ProcessIdentityReadFailureObserver,
): string | null {
  if (isWindowsHostPlatform()) return readWindowsProcessRow(pid)?.startTime ?? null;
  if (hostPlatform() === 'darwin') {
    const observed = readDarwinIdentity(pid);
    if (observed.outcome === 'unanswered' && observed.failure) onUnavailable?.(observed.failure);
    return observed.outcome === 'observed' ? observed.startTime : null;
  }
  const { value, failure } = readPosixProcessFieldOutcome(pid, 'lstart=');
  if (value !== null) return value;
  if (failure !== undefined) onUnavailable?.({ error: failure, tool: hostPsCommand() });
  return null;
}

/** Check the supplied start time before returning a command. Windows supplies both in one CIM row; Darwin answers both from the one identity observation. */
export function readProcessCommand(
  pid: number,
  expectedStartTime?: string,
  onUnavailable?: ProcessIdentityReadFailureObserver,
): string | null {
  if (isWindowsHostPlatform()) {
    const row = readWindowsProcessRow(pid);
    if (expectedStartTime !== undefined && row?.startTime !== expectedStartTime) return null;
    return row?.command ?? null;
  }
  if (hostPlatform() === 'darwin') return readDarwinCommand(pid, expectedStartTime, onUnavailable);
  if (expectedStartTime !== undefined) {
    if (readProcessStartTime(pid, onUnavailable) !== expectedStartTime) return null;
  }
  const command = readPosixProcessFieldOutcome(pid, 'command=');
  if (command.failure !== undefined)
    onUnavailable?.({ error: command.failure, tool: hostPsCommand() });
  return command.value;
}

// A terminated Windows process leaves the CIM table, so no live pid there can be a zombie.
export function isProcessZombie(pid: number): boolean {
  if (isWindowsHostPlatform()) return false;
  if (hostPlatform() === 'darwin') {
    const observed = readDarwinIdentity(pid);
    return observed.outcome === 'observed' && observed.state.startsWith('Z');
  }
  return readPosixProcessFieldOutcome(pid, 'state=').value?.startsWith('Z') ?? false;
}

/** One blocking snapshot; unanswered pids are unknown, never absence. Use the async variant from waiting paths. */
export function readHostProcessIdentityObservations(
  pids: Iterable<number>,
): ReadonlyMap<number, HostProcessIdentityObservation> {
  const selected = uniquePositivePids(pids);
  if (darwinIdentityObserver()) return macosIdentityObservations(selected);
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
  if (darwinIdentityObserver()) return macosIdentityObservations(selected);
  const stats = await Promise.all(selected.map((pid) => readLinuxProcessStatAsync(pid)));
  const { rows, unread } = splitByLinuxStat(selected, stats);
  if (unread.length === 0) return identityObservations(rows);
  const listed = await withoutCommandExecutorOverride(() =>
    readHostProcessIdentityRowsAsync(unread),
  );
  return identityObservations([...rows, ...listed]);
}

function macosIdentityObservations(pids: readonly number[]) {
  const rows: HostProcessIdentityRow[] = [];
  for (const pid of pids) {
    const observed = readDarwinIdentity(pid);
    if (observed.outcome === 'observed')
      rows.push({ pid, state: observed.state, startTime: observed.startTime });
  }
  return identityObservations(rows);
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
  return new Map(rows.map(({ pid, state, startTime }) => [pid, { state, startTime }]));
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
    row.startTime === null ? [] : [{ pid: row.pid, state: 'R', startTime: row.startTime }],
  );
}

type HostProcessField = 'lstart=' | 'command=' | 'state=';

function readPosixProcessFieldOutcome(pid: number, field: HostProcessField): PosixProcessFieldRead {
  if (!Number.isInteger(pid) || pid <= 0) return { value: null };
  if (field === 'lstart=') {
    const token = readLinuxProcessStat(pid)?.startTime;
    if (token !== undefined) return { value: token };
  }
  try {
    const args = ['-p', String(pid), '-o', field];
    const result = runCmdSync(hostPsCommand(), args, hostPsOptions(PS_TIMEOUT_MS));
    const value = result.exitCode !== 0 ? null : result.stdout.trim() || null;
    return { value: field === 'lstart=' && value !== null ? posixStartTimeToken(value) : value };
  } catch (error) {
    return { value: null, failure: error };
  }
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

/* Windows branch (#3291): no `ps`; one CIM query gives CreationDate (PID-reuse proof) and CommandLine (daemon-identity match); a terminated process leaves the table. */

const isWindowsHostPlatform = (): boolean => hostPlatform() === 'win32';

// Rows are `pid|ppid|creation|command`: the invariant-culture creation stamp compares equal on every read of one lifetime; a null field prints empty, and a `|` in the flattened command line only lands in the final group.
const WINDOWS_PROCESS_ROW_BODY =
  ' | ForEach-Object {' +
  ' $birth = if ($_.CreationDate) {' +
  " $_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmssfffffff'," +
  ' [System.Globalization.CultureInfo]::InvariantCulture)' +
  " } else { '' };" +
  " '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $birth," +
  String.raw` ($_.CommandLine -replace '[\r\n]+', ' ') }`;

function windowsProcessQueryArgs(pids: readonly number[]): string[] {
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(' OR ');
  const source = filter
    ? `Get-CimInstance -ClassName Win32_Process -Filter '${filter}'`
    : 'Get-CimInstance -ClassName Win32_Process';
  // The console is pinned to UTF-8: the OEM code page would mojibake a non-ASCII command line the identity check compares byte-for-byte.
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

const windowsBudgetMs = (timeoutMs?: number): number =>
  Math.min(
    Math.max(timeoutMs ?? WINDOWS_IDENTITY_TIMEOUT_MS, WINDOWS_PS_TIMEOUT_MS),
    NODE_TIMER_MAX_DELAY_MS,
  );

async function listWindowsHostProcesses(
  options: ListHostProcessesOptions,
): Promise<HostProcessInfo[]> {
  const result = await (options.runCommand ?? runCmd)(
    WINDOWS_PROCESS_TOOL,
    windowsProcessQueryArgs([]),
    {
      allowFailure: true,
      timeoutMs: windowsBudgetMs(options.timeoutMs),
    },
  );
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
    hostPsOptions(options.timeoutMs),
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
    } catch {}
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

/** `stopped`: the host released the pid or proved it names a different process; `retained`: `signal-failed` (refused by errno), `exit-timeout` (budget outlived), `identity-unverified` (no proof which process a signal reaches). */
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

/** Projects a retained verdict onto the publishable keys: a forwarding layer forwards only these. */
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

/** Names a pid the stop left alone — never "still running": the host refused to describe it, so nothing was signaled. */
export function describeUnconfirmedProcessStop(pid: number, claimedAs: string): string {
  return `pid ${pid} could not be confirmed as ${claimedAs}, so no signal was sent to it`;
}

/** Which verdict a retained stop recorded, as it travels through untyped error `details`. */
type ConfirmedProcessStopReason = Extract<ConfirmedProcessStop, { status: 'retained' }>['reason'];

/** Whether `reason` names a retained stop verdict; forwarding gates on this rather than on error text. */
function isConfirmedProcessStopReason(value: unknown): value is ConfirmedProcessStopReason {
  return value === SIGNAL_FAILED || value === EXIT_TIMEOUT || value === IDENTITY_UNVERIFIED;
}

/** The verdict a nested layer published, or nothing when the error carries no stop verdict. */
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

/** The one TERM-then-KILL escalation in host-kit. Every signal needs a host-confirmed identity ({@link judgeProcessIdentity}); an unreadable identity retains, and a refusal is not absence. */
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
  // A refused graceful signal is the whole verdict: the host refuses SIGKILL by the same permission check.
  if (stage.proof === 'refused')
    return { status: 'retained', reason: SIGNAL_FAILED, signal, errno: stage.errno };
  return { status: 'retained', reason: IDENTITY_UNVERIFIED };
}

/** Pre-signal identity proof: `released` when `kill(pid, 0)` fails, else {@link judgeProcessIdentity}. */
async function proveStopTargetIdentity(
  target: ProcessStopTarget,
): Promise<ProcessIdentityVerdict | 'released'> {
  if (!isStopPidLive(target.pid)) return 'released';
  return judgeProcessIdentity(target.identity, await readProcessIdentityFacts(target.pid));
}

/** What one signal stage proved, within the budget that stage was given. */
type SignalStageProof =
  | Readonly<{ proof: 'exited' | 'reassigned' | 'unverified' | 'survived' }>
  | Readonly<{ proof: 'refused'; errno: string }>;

/** Sends one signal and waits its budget. A pid that outlives the budget is judged again — also the next signal's identity proof — because `kill(pid, 0)` cannot tell a zombie or an exited Windows process with open handles from a live one. */
async function proveSignalStage(
  target: ProcessStopTarget,
  signal: StopSignal,
  timeoutMs: number,
): Promise<SignalStageProof> {
  const errno = signalProcessForStop(target.pid, signal);
  // `ESRCH` is absence; any other refusal still leaves a live pid worth waiting on.
  if (errno === 'ESRCH') return { proof: 'exited' };
  if (await waitForStopPidRelease(target.pid, timeoutMs)) return { proof: 'exited' };
  const verdict = await proveStopTargetIdentity(target);
  if (verdict === 'released' || verdict === 'exited') return { proof: 'exited' };
  if (verdict === 'reassigned') return { proof: 'reassigned' };
  if (errno !== undefined) return { proof: 'refused', errno };
  return { proof: verdict === 'unverified' ? 'unverified' : 'survived' };
}

const STOP_LIVENESS_POLL_MS = 50;

/** Whether `kill(pid, 0)` finds the process. Unlike `isProcessAlive`, only `ESRCH` releases a pid: an answer that is not about the process must not become permission to forget it. */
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
    // Only an errno classifies a stop outcome; a Node argument fault reported as a refusal would invent a process.
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && ERRNO_CODE.test(code)) return code;
    throw error;
  }
}

export const ERRNO_CODE = /^E[A-Z0-9]+$/;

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
