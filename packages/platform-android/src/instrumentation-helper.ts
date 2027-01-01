import type { AndroidAdbProcess } from './adb-executor.ts';
// Shared primitives for the Android instrumentation helpers (snapshot + multi-touch).
// Both helpers drive `am instrument -w` and parse the resulting
// INSTRUMENTATION_STATUS / INSTRUMENTATION_RESULT key/value records, and both
// validate a bundled JSON manifest with the same integer/literal field rules.

type AndroidInstrumentationRecordState = {
  status: Array<Record<string, string>>;
  results: Array<Record<string, string>>;
  currentStatus: Record<string, string> | null;
  currentResult: Record<string, string> | null;
};

export function parseInstrumentationRecords(output: string): {
  status: Array<Record<string, string>>;
  results: Array<Record<string, string>>;
} {
  const state: AndroidInstrumentationRecordState = {
    status: [],
    results: [],
    currentStatus: null,
    currentResult: null,
  };

  for (const line of output.split(/\r?\n/)) {
    readInstrumentationRecordLine(line, state);
  }
  flushInstrumentationRecords(state);
  return { status: state.status, results: state.results };
}

/**
 * The helper's own last word. A helper that Android refuses UiAutomation cannot finish with a result,
 * so it reports that failure as a status record.
 */
export function findFinalHelperRecord(
  output: string,
  protocol: string,
): Record<string, string> | undefined {
  const { results, status } = parseInstrumentationRecords(output);
  return (
    results.find((record) => record.agentDeviceProtocol === protocol) ??
    status.find((record) => record.agentDeviceProtocol === protocol && record.ok === 'false')
  );
}

function readInstrumentationRecordLine(
  line: string,
  state: AndroidInstrumentationRecordState,
): void {
  if (line.startsWith('INSTRUMENTATION_STATUS: ')) {
    state.currentStatus ??= {};
    readKeyValue(line.slice('INSTRUMENTATION_STATUS: '.length), state.currentStatus);
    return;
  }
  if (line.startsWith('INSTRUMENTATION_STATUS_CODE: ')) {
    flushStatusRecord(state);
    return;
  }
  if (line.startsWith('INSTRUMENTATION_RESULT: ')) {
    state.currentResult ??= {};
    readKeyValue(line.slice('INSTRUMENTATION_RESULT: '.length), state.currentResult);
    return;
  }
  if (line.startsWith('INSTRUMENTATION_CODE: ')) {
    flushResultRecord(state);
  }
}

function flushInstrumentationRecords(state: AndroidInstrumentationRecordState): void {
  flushStatusRecord(state);
  flushResultRecord(state);
}

function flushStatusRecord(state: {
  status: Array<Record<string, string>>;
  currentStatus: Record<string, string> | null;
}): void {
  if (state.currentStatus) {
    state.status.push(state.currentStatus);
    state.currentStatus = null;
  }
}

function flushResultRecord(state: {
  results: Array<Record<string, string>>;
  currentResult: Record<string, string> | null;
}): void {
  if (state.currentResult) {
    state.results.push(state.currentResult);
    state.currentResult = null;
  }
}

function readKeyValue(line: string, target: Record<string, string>): void {
  const separator = line.indexOf('=');
  if (separator < 0) {
    return;
  }
  target[line.slice(0, separator)] = line.slice(separator + 1);
}

export function readInstrumentationResultNumber(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * A comma-separated list of non-negative decimal integers; an empty value is an empty list, and any
 * entry that is not plain decimal digits (an empty entry, hex, a sign, a fraction) makes it absent.
 */
export function readInstrumentationResultIntegerList(
  value: string | undefined,
): number[] | undefined {
  if (value === undefined) return undefined;
  if (value === '') return [];
  const entries = value.split(',');
  return entries.every((entry) => /^\d+$/.test(entry)) ? entries.map(Number) : undefined;
}

export function readInstrumentationResultBoolean(value: string | undefined): boolean | undefined {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  return undefined;
}

/**
 * What an `am instrument` run that returned no usable report says about its own end.
 *
 * Private by construction: no line of either stream is copied. The fields below are parsed from
 * stdout protocol records, plus the startup-failure component from a strict whole-line envelope on
 * either stream. A snapshot payload or raw XML the helper printed has no way in.
 */
export type AndroidInstrumentationExitResult = {
  /** Host process exit status; `null` when a signal ended it. */
  exitCode: number | null;
  signal?: string;
  /** `INSTRUMENTATION_CODE`. */
  resultCode?: number;
  /** The last `INSTRUMENTATION_STATUS_CODE`. */
  statusCode?: number;
  /** `INSTRUMENTATION_ABORTED`: the system ended the run before it reported. */
  aborted?: string;
  /** The component of `INSTRUMENTATION_FAILED`: the run never started. */
  failed?: string;
  shortMsg?: string;
  longMsg?: string;
  error?: string;
  stack?: string;
  /**
   * Fields dropped whole because their value looked like snapshot content (markup, an
   * attribute-like assignment, a payload record) or because a line of it was cut at the line limit.
   */
  withheldFields?: Array<MessageField | 'aborted'>;
};

const LINE_MAX_CHARS = 4_096;
const MESSAGE_FIELD_MAX_CHARS = 2_048;
// A startup failure is read only from a whole line of one of the three shapes AOSP prints; a
// component name has no space, quote or angle bracket, so a line holding any other text cannot match.
const COMPONENT = '([A-Za-z0-9_.$/]*)';
const FAILED_ENVELOPES = [
  new RegExp(`^INSTRUMENTATION_FAILED: ?${COMPONENT}$`),
  new RegExp(`^android\\.util\\.AndroidException: INSTRUMENTATION_FAILED: ${COMPONENT}$`),
  new RegExp(`^onError: commandError=(?:true|false) message=INSTRUMENTATION_FAILED: ${COMPONENT}$`),
];
// A message is withheld whole, with no list of what the snapshot XML can contain: any
// attribute-like assignment, any markup or entity, or a payload record. The accepted cost is that a
// crash message with an ordinary `key="value"` is withheld too; `withheldFields` still says it existed.
const ATTRIBUTE_LIKE_RE = /[A-Za-z][\w:-]*\s*=\s*["']/;
const MARKUP_RE = /[<>]|&[A-Za-z][A-Za-z0-9]*;|&#|payloadBase64/i;

/** Only the JVM tokens `<init>` and `<clinit>` are exempt from the markup rule. */
function holdsSnapshotMarker(text: string): boolean {
  return (
    ATTRIBUTE_LIKE_RE.test(text) ||
    MARKUP_RE.test(text.replaceAll('<init>', '').replaceAll('<clinit>', ''))
  );
}

const ABORTED_RE = /^INSTRUMENTATION_ABORTED:[ \t]?(.*)$/;
const PROTOCOL_RECORD_RE = /^INSTRUMENTATION_(?:STATUS|STATUS_CODE|RESULT|CODE|ABORTED|FAILED):/;
const VALUE_RECORD_RE = /^INSTRUMENTATION_(?:STATUS|RESULT): ([^=]*)=(.*)$/;
const CODE_RE = /^INSTRUMENTATION_(STATUS_CODE|CODE): (-?\d+)\s*$/;
// How `ActivityManagerService` reports an instrumentation it refused to start, before `am` prints
// INSTRUMENTATION_FAILED. The snapshot helper itself only reports status 1 (a chunk) and 2 (ready).
const SYSTEM_REFUSAL_REPORTER = 'ActivityManagerService';
const SYSTEM_REFUSAL_STATUS_CODE = -1;
// The refusal's stdout lines by record kind and key; Bundle order decides which key comes first.
const SYSTEM_REFUSAL_SHAPES = [
  'STATUS Error,STATUS id,STATUS_CODE',
  'STATUS id,STATUS Error,STATUS_CODE',
] as const;
// The protocol keys whose values are text, by the field they fill.
const MESSAGE_FIELDS = { shortMsg: 'shortMsg', longMsg: 'longMsg', Error: 'error', stack: 'stack' };
type MessageField = 'shortMsg' | 'longMsg' | 'error' | 'stack';

type LineAssembler = { write(chunk: string): void; end(): void };

/** Splits one stream into lines; a line longer than `LINE_MAX_CHARS` keeps its head and is reported as cut. */
function createLineAssembler(onLine: (line: string, cut: boolean) => void): LineAssembler {
  let pending = '';
  let cut = false;
  const append = (text: string) => {
    pending += text;
    if (pending.length <= LINE_MAX_CHARS) return;
    cut = true;
    pending = pending.slice(0, LINE_MAX_CHARS);
  };
  const flush = () => {
    onLine(pending.replace(/\r$/, ''), cut);
    pending = '';
    cut = false;
  };
  return {
    write(chunk) {
      let rest = chunk;
      for (let newline = rest.indexOf('\n'); newline >= 0; newline = rest.indexOf('\n')) {
        append(rest.slice(0, newline));
        flush();
        rest = rest.slice(newline + 1);
      }
      append(rest);
    },
    end() {
      if (pending) flush();
    },
  };
}

/** One run's output, read as two streams with a parser state each. */
function createInstrumentationOutput() {
  const fields: Partial<
    Record<MessageField | 'aborted' | 'failed', string> &
      Record<'resultCode' | 'statusCode', number>
  > = {};
  let open: MessageField | undefined;
  const withheld = new Set<MessageField | 'aborted'>();
  // Every non-blank stdout line by kind and key, never by value, for `isSystemRefusal`.
  let shapeLength = 0;
  let shapeCandidates: readonly string[] = SYSTEM_REFUSAL_SHAPES;
  let hasShapeLine = false;
  let reportedBySystem = false;
  /** A line the limit cut cannot be proven clean, so its field is withheld like a marked one. */
  const checked = (field: MessageField | 'aborted', text: string, cut: boolean) => {
    if (cut || holdsSnapshotMarker(text)) withheld.add(field);
    return text;
  };
  const readFailed = (line: string, cut: boolean): boolean => {
    if (cut) return false;
    for (const envelope of FAILED_ENVELOPES) {
      const match = envelope.exec(line);
      if (match) {
        fields.failed ??= match[1] ?? '';
        return true;
      }
    }
    return false;
  };
  const readStdoutLine = (line: string, cut: boolean) => {
    if (line.trim() !== '' && shapeCandidates.length > 0) {
      const part = `${hasShapeLine ? ',' : ''}${stdoutLineShape(line, cut)}`;
      shapeCandidates = shapeCandidates.filter((shape) => shape.startsWith(part, shapeLength));
      shapeLength += part.length;
      hasShapeLine = true;
    }
    if (readFailed(line, cut)) {
      open = undefined;
    } else if (PROTOCOL_RECORD_RE.test(line)) {
      open = readProtocolRecord(line, cut);
    } else if (open) {
      fields[open] = appendLine(fields[open], checked(open, line, cut));
    }
  };
  const readCodeRecord = (kind: string, value: number) => {
    if (kind === 'CODE') fields.resultCode ??= value;
    else fields.statusCode = value;
  };
  const readAbortedRecord = (message: string, cut: boolean) => {
    if (fields.aborted !== undefined) return;
    // The abort message is one line; whatever follows it is not part of it.
    fields.aborted = checked('aborted', message, cut).slice(0, MESSAGE_FIELD_MAX_CHARS);
  };
  /** Answers the message field a value record opens, if any. */
  const readMessageRecord = (key: string, value: string, cut: boolean) => {
    const field = messageFieldOf(key);
    if (!field || fields[field] !== undefined) return undefined;
    fields[field] = checked(field, value, cut).slice(0, MESSAGE_FIELD_MAX_CHARS);
    return field;
  };
  /** Reads one protocol record; answers the message field whose value it opens, if any. */
  const readProtocolRecord = (line: string, cut: boolean): MessageField | undefined => {
    const code = CODE_RE.exec(line);
    if (code) {
      const value = Number(code[2]);
      if (Number.isSafeInteger(value)) readCodeRecord(code[1]!, value);
      return undefined;
    }
    const aborted = ABORTED_RE.exec(line);
    if (aborted) {
      readAbortedRecord(aborted[1] ?? '', cut);
      return undefined;
    }
    const record = VALUE_RECORD_RE.exec(line);
    if (!record) return undefined;
    if (record[1] === 'id' && line.startsWith('INSTRUMENTATION_STATUS:')) {
      reportedBySystem = record[2] === SYSTEM_REFUSAL_REPORTER;
    }
    return readMessageRecord(record[1]!, record[2] ?? '', cut);
  };
  const stdout = createLineAssembler(readStdoutLine);
  const stderr = createLineAssembler(readFailed);
  return {
    writeStdout: stdout.write,
    writeStderr: stderr.write,
    /** Finalizing reads the line still being written; a snapshot of a live process does not. */
    result(
      exitCode: number | null | undefined,
      signal: string | null | undefined,
      final: boolean,
    ): AndroidInstrumentationExitResult {
      if (final) {
        stdout.end();
        stderr.end();
      }
      const shown = { ...fields };
      for (const field of withheld) delete shown[field];
      const { aborted, failed, shortMsg, longMsg, error, stack, resultCode, statusCode } = shown;
      return {
        exitCode: exitCode ?? null,
        ...(signal ? { signal } : {}),
        ...(resultCode !== undefined ? { resultCode } : {}),
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(aborted !== undefined ? { aborted: aborted.trim() } : {}),
        ...(failed !== undefined ? { failed } : {}),
        ...(shortMsg !== undefined ? { shortMsg: shortMsg.trimEnd() } : {}),
        ...(longMsg !== undefined ? { longMsg: longMsg.trimEnd() } : {}),
        ...(error !== undefined ? { error: error.trimEnd() } : {}),
        ...(stack !== undefined ? { stack: stack.trimEnd() } : {}),
        ...(withheld.size > 0 ? { withheldFields: [...withheld].sort() } : {}),
      };
    },
    /**
     * Stdout held the system's refusal to start the run and nothing else: a status holding just an
     * `Error` and `id=ActivityManagerService`, then status code -1, and no other line.
     */
    isSystemRefusal: () =>
      shapeCandidates.some((shape) => shape.length === shapeLength) &&
      reportedBySystem &&
      fields.statusCode === SYSTEM_REFUSAL_STATUS_CODE,
  };
}

/** A stdout line by record kind and key only; anything else is told apart only as protocol or text. */
function stdoutLineShape(line: string, cut: boolean): string {
  if (cut) return 'cut';
  const code = CODE_RE.exec(line);
  if (code) return code[1]!;
  const record = VALUE_RECORD_RE.exec(line);
  if (record) {
    return `${line.startsWith('INSTRUMENTATION_STATUS:') ? 'STATUS' : 'RESULT'} ${record[1]}`;
  }
  return PROTOCOL_RECORD_RE.test(line) ? 'protocol' : 'text';
}

function messageFieldOf(key: string): MessageField | undefined {
  return Object.hasOwn(MESSAGE_FIELDS, key)
    ? (MESSAGE_FIELDS[key as keyof typeof MESSAGE_FIELDS] as MessageField)
    : undefined;
}

function appendLine(value: string | undefined, line: string): string | undefined {
  const next = `${value ?? ''}\n${line}`;
  return next.length > MESSAGE_FIELD_MAX_CHARS ? value : next;
}

/**
 * The helper's stderr as far as it is safe to show a caller (#4026). The run's stderr can carry
 * snapshot text: `am instrument` interleaves the device process's output, and a tagless hierarchy
 * fragment reads as `ret" text="…" />`. A line holding such content — an attribute-like assignment,
 * markup, an entity, or a payload record — is withheld whole, as is one the budget cannot hold,
 * since a cut line cannot be proven clean. What is kept stays inside `STDERR_DIAGNOSTIC_MAX_CHARS`,
 * so the cause line a provider reads (`uiautomator unavailable`, `am: Killed`) survives and screen
 * text does not. `withheldLines` counts every withheld line so the omission stays on the record.
 */
export function readAndroidHelperStderrDiagnostic(
  stderr: unknown,
): Readonly<{ stderr?: string; withheldLines: number }> | undefined {
  if (typeof stderr !== 'string') return undefined;
  const kept: string[] = [];
  let withheld = 0;
  let keptLength = 0;
  for (const line of stderr.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      keptLength + trimmed.length + 1 > STDERR_DIAGNOSTIC_MAX_CHARS ||
      holdsSnapshotMarker(trimmed)
    ) {
      withheld += 1;
      continue;
    }
    kept.push(trimmed);
    keptLength += trimmed.length + 1;
  }
  if (kept.length === 0) {
    return withheld > 0 ? { withheldLines: withheld } : undefined;
  }
  return { stderr: kept.join('\n'), withheldLines: withheld };
}

// Matches the cap the parsed instrumentation fields are held to, so one budget covers every
// helper-output field an error can carry.
const STDERR_DIAGNOSTIC_MAX_CHARS = MESSAGE_FIELD_MAX_CHARS;

/**
 * Whether a finished run is a start the system refused, and nothing else. All of these hold:
 * - `am instrument` reported `INSTRUMENTATION_FAILED`;
 * - the process exited with a non-zero code;
 * - no signal ended it;
 * - its stdout is the system's refusal report and nothing else.
 */
export function isRefusedInstrumentationStart(run: InstrumentationRun): boolean {
  const output = readInstrumentationOutput(run);
  const result = output.result(run.exitCode, run.signal, true);
  return (
    result.failed !== undefined &&
    result.exitCode !== null &&
    result.exitCode !== 0 &&
    result.signal === undefined &&
    output.isSystemRefusal()
  );
}

type InstrumentationRun = {
  stdout: string;
  stderr: string;
  exitCode: number | null | undefined;
  signal?: string | null;
};

function readInstrumentationOutput(run: InstrumentationRun) {
  const output = createInstrumentationOutput();
  output.writeStdout(run.stdout);
  output.writeStderr(run.stderr);
  return output;
}

export function readInstrumentationExitResult(
  run: InstrumentationRun,
): AndroidInstrumentationExitResult {
  return readInstrumentationOutput(run).result(run.exitCode, run.signal, true);
}

/** The exit of a spawned helper process and what it printed. */
export type AndroidInstrumentationProcessRecord = {
  /** Settles when the process's output streams have closed, the point its output is complete. */
  closed: Promise<void>;
  /** The process's exit result once its streams have closed, or `undefined` before that. */
  exitResult(): AndroidInstrumentationExitResult | undefined;
  /**
   * What the process has printed so far, for a process that is still running. A line still being
   * written is left out, and the record keeps reading it.
   */
  current(): AndroidInstrumentationExitResult;
};

export function recordInstrumentationProcess(
  child: AndroidAdbProcess,
): AndroidInstrumentationProcessRecord {
  const output = createInstrumentationOutput();
  const listen = (stream: AndroidAdbProcess['stdout'], write: (chunk: string) => void) => {
    const decoder = new TextDecoder();
    stream?.on('data', (chunk: Buffer | string) => {
      write(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
    });
  };
  listen(child.stdout, output.writeStdout);
  listen(child.stderr, output.writeStderr);
  let isClosed = false;
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      isClosed = true;
      resolve();
    });
  });
  return {
    closed,
    exitResult: () =>
      isClosed ? output.result(child.exitCode, child.signalCode, true) : undefined,
    current: () => output.result(child.exitCode, child.signalCode, false),
  };
}

export {
  readAndroidHelperManifestInteger,
  readAndroidHelperManifestLiteral,
} from './helper-artifacts.ts';
