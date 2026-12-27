import fs from 'node:fs';
import type { ExecOptions, ExecResult } from './exec.ts';
import {
  isCommandStartRefused,
  isCommandTimeoutError,
  runCmd,
  runCmdSync,
  withoutCommandExecutorOverride,
} from './exec.ts';
import type {
  ConfirmedProcessStop,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  IdentityReadRequest,
  ListHostProcessesOptions,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
  ReadProcessIdentityOptions,
  StopSignal,
  WindowsProcessRow,
} from './host-process-types.ts';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

export type {
  ConfirmedProcessStop,
  GracefulStopSignal,
  HostEnvironmentSource,
  HostProcessIdentityFacts,
  HostProcessIdentityObservation,
  HostProcessInfo,
  ListHostProcessesOptions,
  ProcessIdentityVerdict,
  ProcessStopBudget,
  ProcessStopIdentity,
  ProcessStopTarget,
} from './host-process-types.ts';

/**
 * Why a confirmed stop left the process alone. The verdict travels to the caller and, through
 * `confirmedProcessStopDetails`, into `error.details.reason`.
 */
export const PROCESS_STOP_REASONS = {
  // The host refused the signal, usually because another user owns the process.
  signalFailed: { reason: 'signal-failed' },
  // SIGKILL was sent and nothing proved the process exited within the budget it was given.
  exitTimeout: { reason: 'exit-timeout' },
  // Nothing confirmed the pid names the recorded process, so signalling it was refused.
  identityUnverified: { reason: 'identity-unverified' },
} as const satisfies ReasonTable<'process stop'>;

/** Why no process on this host could be identified. */
const PROCESS_READ_REASONS = {
  // macOS refused to start `ps`, as a sandbox around the command does, and `/usr/bin/perl` could not
  // read the process table either, so no daemon can be started, stopped or replaced safely.
  refused: { reason: 'process-table-refused' },
} as const satisfies ReasonTable<'process identity'>;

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

/**
 * What the host says about each pid named, off the event loop: POSIX runs one `ps` for state and
 * start time and one for the command, Windows one CIM query. Unanswered pids map to all-`null`
 * facts: unknown evidence, never absence. Nothing is cached across reads except this process's
 * own identity in `readCurrentOwnerIdentity`; a pid can change hands between two reads.
 */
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
  const psTimeoutMs = budget?.timeoutMs ?? PS_TIMEOUT_MS;
  const [identityRows, commandRows] = await Promise.all([
    readPosixIdentityRowsAsync(pids, psTimeoutMs),
    readHostPsRows(pids, 'pid=,command=', psTimeoutMs, parseHostProcessCommandRows),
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

async function readHostPsRows<Row>(
  pids: readonly number[],
  columns: string,
  timeoutMs: number,
  parse: (stdout: string) => Row[],
): Promise<Row[]> {
  try {
    const result = await runHostPs(pids, columns, { timeoutMs });
    return result.exitCode !== 0 ? [] : parse(result.stdout);
  } catch {
    // A failed ps read is unknown evidence; callers remain fail-closed.
    return [];
  }
}

function parseHostProcessCommandRows(stdout: string): Array<{ pid: number; command: string }> {
  return parseProcessTableRows(stdout, /^\s*(?<pid>\d+)\s+(?<command>.+?)\s*$/s, ['command']);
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

/**
 * `ps` renders `lstart` and non-ASCII argv bytes in the caller's locale and `lstart` in its time
 * zone, and a daemon inherits the locale of the client that started it. Every host `ps` read pins
 * both, as the final word over the child environment, so a process identity one daemon recorded
 * reads the same in the next. `C.UTF-8` keeps the POSIX `lstart` form and argv as UTF-8 text; a
 * host without that locale renders every read in `C`.
 */
const PS_ENV: NodeJS.ProcessEnv = { LC_ALL: 'C.UTF-8', TZ: 'UTC' };

function hostPsOptions(timeoutMs: number): ExecOptions {
  return { allowFailure: true, timeoutMs, envOverrides: PS_ENV };
}

/**
 * One `ps -o` read of the pids named, or of every process. Only when macOS refuses to start `ps`
 * does {@link PERL_PS_SCRIPT} answer instead, with the same rows.
 */
export async function runHostPs(
  pids: readonly number[] | 'all',
  columns: string,
  options: ListHostProcessesOptions,
): Promise<ExecResult> {
  const run = options.runCommand ?? runCmd;
  const execOptions = { ...hostPsOptions(options.timeoutMs), signal: options.signal };
  try {
    const ps = options.runCommand ? 'ps' : hostPsCommand();
    return await run(ps, psArgs(pids, columns), execOptions);
  } catch (error) {
    if (hostPlatform() !== 'darwin' || !isCommandStartRefused(error)) throw error;
  }
  try {
    return await run(PERL_COMMAND, perlPsArgs(pids, columns), { ...execOptions, ...PERL_OPTIONS });
  } catch (error) {
    throw options.signal?.aborted ? error : perlReadFailure(error);
  }
}

/** {@link runHostPs} for a caller that cannot await. */
function runHostPsSync(pids: readonly number[], columns: string): ExecResult {
  const options = hostPsOptions(PS_TIMEOUT_MS);
  try {
    return runCmdSync(hostPsCommand(), psArgs(pids, columns), options);
  } catch (error) {
    if (hostPlatform() !== 'darwin' || !isCommandStartRefused(error)) throw error;
  }
  try {
    return runCmdSync(PERL_COMMAND, perlPsArgs(pids, columns), { ...options, ...PERL_OPTIONS });
  } catch (error) {
    throw perlReadFailure(error);
  }
}

const psArgs = (pids: readonly number[] | 'all', columns: string): string[] =>
  pids === 'all' ? ['-ax', '-o', columns] : ['-p', pids.join(','), '-o', columns];
const perlPsArgs = (pids: readonly number[] | 'all', columns: string): string[] =>
  ['-TC0', '-e', PERL_PS_SCRIPT, columns].concat(pids === 'all' ? [] : pids.map(String));

/** A slow fallback says nothing about access, so its timeout stays one. */
function perlReadFailure(cause: unknown): AppError {
  if (isCommandTimeoutError(cause)) return cause;
  return new AppError(
    'COMMAND_FAILED',
    `macOS refused to run ${HOST_PS_COMMANDS[0]}, and ${PERL_COMMAND} could not read the process table.`,
    {
      reason: PROCESS_READ_REASONS.refused.reason,
      refusedTool: HOST_PS_COMMANDS[0],
      hint: `A sandbox likely blocks both. Allow ${PERL_COMMAND} and sysctl-read in its profile, or run agent-device outside it.`,
    },
    cause,
  );
}

const PERL_COMMAND = '/usr/bin/perl';
const PERL_OPTIONS = { allowFailure: false, maxBuffer: 1 << 26 } as const;

/**
 * `ps -o` through `sysctl`, which a macOS sandbox allows while it refuses the setuid `/bin/ps`. The
 * offsets are `struct kinfo_proc`, equal on arm64 and x86_64, proved on its own record in every run.
 * `KERN_PROCARGS2` answers the argument count, the zero-padded executable path and the arguments,
 * split as `ps` splits them. A named pid has no command when they are withheld, incomplete, or hold
 * text `ps` would escape, a private-use character, or one this Perl does not know; the whole list
 * shows the process name. Taint mode ignores `PERL5OPT` and `PERL5LIB`.
 */
const PERL_PS_SCRIPT = String.raw`
my ($columns, @pids) = map { /\A([a-z=,]+|[0-9]{1,9})\z/ ? $1 : exit 2 } @ARGV;
sub kernel {
  my ($size, @mib) = @_;
  my ($name, $out, $length) = (pack('i*', @mib), "\0" x $size, pack('Q', $size));
  return if syscall(202, $name, 0 + @mib, $out, $length, 0, 0);
  return substr $out, 0, unpack('Q', $length);
}
sub record {
  my $record = kernel(648, 1, 14, 1, $_[0]) // exit 1;
  exit 1 if $record ne '' && (648 != length $record || $_[0] != unpack '@40 i', $record);
  return $record;
}
sub escaped {
  my $text = $_[0] =~ s/([\t\n])/sprintf '\%03o', ord $1/ger;
  return $text =~ s/([\0-\x1f\x7f])/'^' . chr(64 ^ ord $1)/ger;
}
sub command {
  my $area = kernel(1 << 20, 1, 49, $_[0]) // return;
  my ($count, $path) = unpack 'i Z*', $area;
  $area =~ s/\A.{4}\Q$path\E\0+//s or return;
  my @arguments = split /\0/, $area, $count + 1;
  return if $count < 1 || @arguments <= $count;
  my $text = my $command = escaped(join ' ', @arguments[0 .. $count - 1]);
  return utf8::decode($text) && $text !~ /\p{C}/ ? $command : undef;
}
my @records = @pids ? map { record($_) } $$, @pids : unpack '(a648)*', kernel(1 << 24, 1, 14, 0) // '';
exit 1 if grep { $_ ne '' && 648 != length } @records;
my ($own) = grep { $_ ne '' && $$ == unpack '@40 i', $_ } @records;
my ($birth, $parent) = unpack 'q @560 i', $own // exit 1;
exit 1 if $parent != getppid || abs($birth - $^T) > 60;
for (grep { $_ ne '' } @records[(@pids ? 1 : 0) .. $#records]) {
  my ($start, $status, $pid, $name, $ppid) = unpack 'q @36 C @40 i @243 Z17 @560 i', $_;
  my %row = (pid => $pid, ppid => $ppid, lstart => scalar localtime $start);
  $row{state} = $status == 5 ? 'Z' : $status == 4 ? 'T' : 'R';
  if ($columns =~ /command/) {
    $row{command} = $status == 5 ? '<defunct>' : command($pid) // (@pids ? '' : escaped("($name)"));
  }
  print join(' ', @row{split /=,?/, $columns}), "\n";
}
`;

const PS_LSTART = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const PS_MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/**
 * The start token of a pinned `lstart` read: `posix:<epochMs>`. The fields are UTC wall-clock time,
 * so they are never parsed in the reader's zone. An unreadable rendering is unknown evidence.
 */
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

/** The birth instant a `posix:` start token names, in the only form a read writes. */
export function posixStartTimeMs(token: string): number | undefined {
  const epochMs = Number(/^posix:(0|[1-9]\d*000)$/.exec(token)?.[1]);
  return epochMs <= POSIX_TOKEN_MAX_EPOCH_MS ? epochMs : undefined;
}

/** The source of a start token. A `posix:` value has one only in the form a read writes. */
function startTimeTokenSource(value: string): 'linux' | 'posix' | 'windows' | undefined {
  if (value.startsWith('linux:')) return 'linux';
  if (posixStartTimeMs(value) !== undefined) return 'posix';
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

/** `throwRefusal` reports `process-table-refused`; every other failed read stays unknown. */
export function readProcessStartTime(pid: number, throwRefusal = false): string | null {
  if (isWindowsHostPlatform()) return readWindowsProcessRow(pid)?.startTime ?? null;
  return readPosixProcessField(pid, 'lstart=', throwRefusal);
}

export const isProcessTableRefused = (error: unknown): boolean =>
  error instanceof AppError && error.details?.reason === PROCESS_READ_REASONS.refused.reason;

/** Check the supplied start time before returning a command. Windows supplies both in one row. */
export function readProcessCommand(pid: number, expectedStartTime?: string): string | null {
  if (isWindowsHostPlatform()) {
    const row = readWindowsProcessRow(pid);
    if (expectedStartTime !== undefined && row?.startTime !== expectedStartTime) return null;
    return row?.command ?? null;
  }
  if (expectedStartTime !== undefined && readProcessStartTime(pid) !== expectedStartTime) {
    return null;
  }
  return readPosixProcessField(pid, 'command=');
}

// A terminated Windows process leaves the CIM table rather than lingering in it
// unreaped, so no live pid on that host can be a zombie: the question is answered
// without a process-table probe, and exit proof stays liveness-and-lifetime.
export function isProcessZombie(pid: number): boolean {
  if (isWindowsHostPlatform()) return false;
  return readPosixProcessField(pid, 'state=')?.startsWith('Z') ?? false;
}

/** One blocking snapshot; unanswered pids are unknown, never absence. Use the async variant from waiting paths. */
export function readHostProcessIdentityObservations(
  pids: Iterable<number>,
): ReadonlyMap<number, HostProcessIdentityObservation> {
  const selected = uniquePositivePids(pids);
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
  const stats = await Promise.all(selected.map((pid) => readLinuxProcessStatAsync(pid)));
  const { rows, unread } = splitByLinuxStat(selected, stats);
  if (unread.length === 0) return identityObservations(rows);
  // What a host says about a pid is never a toolchain command to route elsewhere, so the
  // query leaves the executor scope the way the synchronous probe already ignores it.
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

const IDENTITY_COLUMNS = 'pid=,state=,lstart=';

function readHostProcessIdentityRowsSync(
  pids: readonly number[],
): readonly HostProcessIdentityRow[] {
  if (isWindowsHostPlatform()) {
    return windowsProcessIdentityRows(readWindowsProcessRows(pids));
  }
  try {
    const { exitCode, stdout } = runHostPsSync(pids, IDENTITY_COLUMNS);
    return (exitCode === 0 ? parsePsIdentityRows(stdout) : []).flatMap((row) =>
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
  const listed = await readHostPsRows(pids, IDENTITY_COLUMNS, timeoutMs, parsePsIdentityRows);
  const rows = await Promise.all(
    listed.map(async (row) => identityRows(row, await readLinuxProcessStatAsync(row.pid))),
  );
  return rows.flat();
}

type PsIdentityRow = Readonly<{ pid: number; state: string; lstart: string }>;

function parsePsIdentityRows(stdout: string): PsIdentityRow[] {
  const rowPattern = /^\s*(?<pid>\d+)\s+(?<state>\S+)\s+(?<lstart>.+?)\s*$/;
  return parseProcessTableRows(stdout, rowPattern, ['state', 'lstart']);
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

function readPosixProcessField(
  pid: number,
  field: 'lstart=' | 'command=' | 'state=',
  throwRefusal = false,
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (field === 'lstart=') {
    const token = readLinuxProcessStat(pid)?.startTime;
    if (token !== undefined) return token;
  }
  try {
    const { exitCode, stdout } = runHostPsSync([pid], field);
    const value = (exitCode === 0 && stdout.trim()) || null;
    return field === 'lstart=' && value !== null ? posixStartTimeToken(value) : value;
  } catch (error) {
    if (throwRefusal && isProcessTableRefused(error)) throw error;
    return null;
  }
}

type ProcessTableRow<Field extends string> = Record<Field, string> &
  Readonly<{ pid: number; ppid: number | undefined }>;

const hasGroups = <Name extends string>(
  groups: Record<string, string> | undefined,
  names: readonly Name[],
): groups is Record<Name, string> => names.every((name) => groups?.[name] !== undefined);

/** Walks process-table stdout, keeping rows with a positive `pid` group and every named field. */
function parseProcessTableRows<Field extends string>(
  stdout: string,
  rowPattern: RegExp,
  fields: readonly Field[],
): ProcessTableRow<Field>[] {
  const rows: ProcessTableRow<Field>[] = [];
  for (const line of stdout.replace(/^\uFEFF/, '').split('\n')) {
    const groups = rowPattern.exec(line)?.groups;
    const pid = Number(groups?.pid);
    const ppid = Number(groups?.ppid);
    if (!Number.isInteger(pid) || pid <= 0 || !hasGroups(groups, fields)) continue;
    rows.push({ ...groups, pid, ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : undefined });
  }
  return rows;
}

export function parseHostProcessList(stdout: string): HostProcessInfo[] {
  const rowPattern = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<command>.+?)\s*$/s;
  return parseProcessTableRows(stdout, rowPattern, ['command']);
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
  const rowPattern = /^(?<pid>\d+)\|(?<ppid>\d+)\|(?<birth>[^|]*)\|(?<command>.*)\r?$/;
  return parseProcessTableRows(stdout, rowPattern, ['birth', 'command']).map(
    ({ pid, ppid, birth, command }) => ({
      pid,
      ...(ppid !== undefined ? { ppid } : {}),
      startTime: birth || null,
      command: command || null,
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
  const result = await runHostPs('all', 'pid=,ppid=,command=', options);
  if (result.exitCode !== 0) return [];
  return parseHostProcessList(result.stdout);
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

/** What one signal stage proved, within the budget that stage was given. */
type SignalStageProof =
  | Readonly<{ proof: 'exited' | 'reassigned' | 'unverified' | 'survived' }>
  | Readonly<{ proof: 'refused'; errno: string }>;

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

const ERRNO_CODE = /^E[A-Z0-9]+$/;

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
