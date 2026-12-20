import fs from 'node:fs';
import type { ExecOptions, ExecResult } from './exec.ts';
import { runCmd, runCmdSync } from './exec.ts';
import type {
  HostProcessIdentityObservation,
  HostProcessInfo,
  ListHostProcessesOptions,
  ReadProcessIdentityOptions,
  WindowsProcessRow,
} from './host-process-types.ts';

/**
 * The process-table read layer: the pinned `ps`, `/proc` and CIM queries that answer a pid, the
 * start tokens their rows carry, and the typed refusal vocabulary a read the host refused leaves
 * behind. Judgment, stopping, and observation compose on top in `host-process.ts`.
 */

export function hostPlatform(): NodeJS.Platform {
  return process.platform;
}

export const ERRNO_CODE = /^E[A-Z0-9]+$/;

export const PS_TIMEOUT_MS = 1_000;
// Every POSIX probe runs the first of these that exists, never a PATH lookup, so a hostile PATH
// cannot substitute another `ps`. NixOS keeps procps only in its root-owned system profile. With
// neither present, `/bin/ps` runs and fails closed. Windows hosts take the CIM query instead.
const HOST_PS_COMMANDS = ['/bin/ps', '/run/current-system/sw/bin/ps'] as const;

export function hostPsCommand(): string {
  for (const candidate of HOST_PS_COMMANDS) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return HOST_PS_COMMANDS[0];
}

/**
 * `ps` renders `lstart` and non-ASCII argv bytes in the caller's locale and `lstart` in its time
 * zone, and a daemon inherits the locale of the client that started it. Every host `ps` read pins
 * both, as the final word over the child environment, so a process identity one daemon recorded
 * reads the same in the next. `C.UTF-8` keeps the POSIX `lstart` form and argv as UTF-8 text; a
 * host without that locale renders every read in `C`.
 */
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C.UTF-8', TZ: 'UTC' };

export function hostPsOptions(timeoutMs: number): ExecOptions {
  return { allowFailure: true, timeoutMs, envOverrides: PS_ENV };
}

const PS_LSTART = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const PS_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/**
 * The start token of a pinned `lstart` read: `posix:<epochMs>`. The fields are UTC wall-clock time,
 * so they are never parsed in the reader's zone. An unreadable rendering is unknown evidence.
 */
export function posixStartTimeToken(lstart: string): string | null {
  const match = PS_LSTART.exec(lstart.trim());
  const month = match ? PS_MONTHS.indexOf(match[1]!) : -1;
  if (!match || month < 0) return null;
  const [day, hour, minute, second, year] = match.slice(2).map(Number);
  const token = `posix:${Date.UTC(year!, month, day, hour, minute, second)}`;
  return startTimeTokenSource(token) === 'posix' ? token : null;
}

/** The last instant the four-digit-year `lstart` rendering can name: 9999-12-31T23:59:59Z. */
const POSIX_TOKEN_MAX_EPOCH_MS = 253_402_300_799_000;

/** The source of a start token. A value has one only in the form a read writes it. */
function startTimeTokenSource(value: string): 'linux' | 'posix' | 'windows' | undefined {
  // A linux token is its boot id and clock ticks; a malformed value proves nothing, like a raw
  // rendering, so the shape is required here rather than assumed from the prefix.
  if (/^linux:[^:]+:\d+$/.test(value)) return 'linux';
  const epochMs = /^posix:(0|[1-9]\d*000)$/.exec(value)?.[1];
  if (epochMs !== undefined && Number(epochMs) <= POSIX_TOKEN_MAX_EPOCH_MS) return 'posix';
  return /^\d{21}$/.test(value) ? 'windows' : undefined;
}

/**
 * Positive proof of different lifetimes: two tokens from one source that differ. An unreadable
 * token, tokens from two sources, a malformed token, and a raw `ps` string prove nothing.
 */
export function processStartTimesDiffer(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  const source = startTimeTokenSource(left);
  return source !== undefined && source === startTimeTokenSource(right) && left !== right;
}

const LINUX_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

/** State and start token from one `/proc/<pid>/stat` read, so a reused pid cannot mix lifetimes. */
export function readLinuxProcessStat(pid: number): HostProcessIdentityObservation | null {
  if (process.platform !== 'linux') return null;
  try {
    const bootId = fs.readFileSync(LINUX_BOOT_ID_PATH, 'utf8');
    return parseLinuxProcessStat(bootId, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

/** {@link readLinuxProcessStat} off the event loop. */
export async function readLinuxProcessStatAsync(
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

/* Windows branch (#3291): no `ps`; one CIM query gives CreationDate (PID-reuse proof) and
   CommandLine (daemon-identity match), and a terminated process leaves the table, so no live
   row is a zombie. A failed query is unknown evidence, exactly like a failed `ps`. */

export function isWindowsHostPlatform(): boolean {
  return hostPlatform() === 'win32';
}

const WINDOWS_PS_TIMEOUT_MS = 2_000;
const WINDOWS_IDENTITY_TIMEOUT_MS = 8_000;
const NODE_TIMER_MAX_DELAY_MS = 2_147_483_647;
const WINDOWS_PROCESS_TOOL = 'powershell.exe';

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

export function readWindowsProcessRows(pids: readonly number[]): WindowsProcessRow[] {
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

export async function readWindowsProcessRowsAsync(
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

export async function listWindowsHostProcesses(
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

/** Walks process-table stdout, keeping rows whose first groups are a positive pid (and optional ppid). */
export function parseProcessTableRows<T>(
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

/**
 * Why a process-identity read produced no evidence: only the two host refusals a gate can act on
 * are classified. A read that ran and failed or timed out names no refusal; it stays unknown
 * evidence, so no consumer mistakes a slow host for a refused one.
 */
export const PROCESS_IDENTITY_READ_REASONS = {
  // The host refused the read itself, usually because a sandbox around this process denies it.
  denied: 'process-identity-read-denied',
  // The pinned process-table tool is not installed.
  toolMissing: 'process-identity-tool-missing',
} as const;

/** One {@link PROCESS_IDENTITY_READ_REASONS} spelling: the nested evidence discriminator. */
export type ProcessIdentityReadUnavailableReason =
  (typeof PROCESS_IDENTITY_READ_REASONS)[keyof typeof PROCESS_IDENTITY_READ_REASONS];

/** A process-identity read that produced no evidence: the refusal, the pinned tool it ran, and the errno when one came. */
export type ProcessIdentityReadUnavailable = Readonly<{
  reason: ProcessIdentityReadUnavailableReason;
  tool: string;
  errno?: string;
}>;

/** Captures the refusal of a read the host refused, at the read that lost the evidence. */
export type ProcessIdentityReadRefusalObserver = (refusal: ProcessIdentityReadUnavailable) => void;

/**
 * The shared process-identity reading contract: one pid's lifetime token, zombie state, and
 * command line, beside the typed refusal of a read the host refused. Every field absent or null
 * is unknown evidence, never absence. #5750's plugin fills this contract with a reader consulted
 * ahead of the `ps` reads.
 */
export type ProcessIdentityReading = Readonly<{
  startTime?: string | null;
  zombie?: boolean | null;
  command?: string | null;
  refusal?: ProcessIdentityReadUnavailable;
}>;

/** One process-table reader: answers one pid's identity in one bounded observation. */
export type ProcessIdentityReader = (pid: number) => ProcessIdentityReading;

/** The typed refusal a failed read names, classified from the errno exec reported, never its message: nothing when the failure proves no refusal. */
export function classifyProcessIdentityReadFailure(
  error: unknown,
  tool: string,
): ProcessIdentityReadUnavailable | undefined {
  const errno = readExecErrnoCode(error);
  if (errno === 'EPERM' || errno === 'EACCES')
    return { reason: PROCESS_IDENTITY_READ_REASONS.denied, tool, errno };
  if (errno === 'ENOENT')
    return { reason: PROCESS_IDENTITY_READ_REASONS.toolMissing, tool, errno };
  return undefined;
}

/** Walks the cause chain exec leaves under its own error for the errno it reported, if any. */
function readExecErrnoCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && ERRNO_CODE.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** The typed refusal an untrusted value names, or nothing: untyped details never become a diagnosis. */
export function readProcessIdentityUnavailable(
  value: unknown,
): ProcessIdentityReadUnavailable | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as { reason?: unknown; tool?: unknown; errno?: unknown };
  if (typeof candidate.tool !== 'string') return undefined;
  if (!isProcessIdentityReadUnavailableReason(candidate.reason)) return undefined;
  if (candidate.errno !== undefined && typeof candidate.errno !== 'string') return undefined;
  return candidate as unknown as ProcessIdentityReadUnavailable;
}

function isProcessIdentityReadUnavailableReason(
  value: unknown,
): value is ProcessIdentityReadUnavailableReason {
  return (Object.values(PROCESS_IDENTITY_READ_REASONS) as string[]).includes(value as string);
}

type HostProcessField = 'lstart=' | 'command=' | 'state=';

/** One process-field read's answer and the typed refusal of the read the host refused: a rejected pid, a table without the pid, and a read that ran and failed or timed out carry no refusal. */
type PosixProcessFieldRead = Readonly<{
  value: string | null;
  refusal?: ProcessIdentityReadUnavailable;
}>;

function readPosixProcessField(pid: number, field: HostProcessField): PosixProcessFieldRead {
  if (!Number.isInteger(pid) || pid <= 0) return { value: null };
  if (field === 'lstart=') {
    const token = readLinuxProcessStat(pid)?.startTime;
    if (token !== undefined) return { value: token };
  }
  try {
    const args = ['-p', String(pid), '-o', field];
    const value = processFieldValue(
      runCmdSync(hostPsCommand(), args, hostPsOptions(PS_TIMEOUT_MS)),
    );
    return {
      value: field === 'lstart=' && value !== null ? posixStartTimeToken(value) : value,
    };
  } catch (error) {
    const refusal = classifyProcessIdentityReadFailure(error, hostPsCommand());
    return refusal === undefined ? { value: null } : { value: null, refusal };
  }
}

function processFieldValue(result: ExecResult): string | null {
  if (result.exitCode !== 0) return null;
  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

export function readProcessStartTime(
  pid: number,
  onRefusal?: ProcessIdentityReadRefusalObserver,
): string | null {
  if (isWindowsHostPlatform()) return readWindowsProcessRow(pid)?.startTime ?? null;
  const read = readPosixProcessField(pid, 'lstart=');
  if (read.refusal !== undefined) onRefusal?.(read.refusal);
  return read.value;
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
  if (expectedStartTime !== undefined && readProcessStartTime(pid, onRefusal) !== expectedStartTime) {
    return null;
  }
  const command = readPosixProcessField(pid, 'command=');
  if (command.refusal !== undefined) onRefusal?.(command.refusal);
  return command.value;
}

// A terminated Windows process leaves the CIM table rather than lingering in it
// unreaped, so no live pid on that host can be a zombie: the question is answered
// without a process-table probe, and exit proof stays liveness-and-lifetime.
export function isProcessZombie(pid: number): boolean {
  if (isWindowsHostPlatform()) return false;
  return readPosixProcessField(pid, 'state=').value?.startsWith('Z') ?? false;
}