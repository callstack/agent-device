import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import {
  androidCaptureFailureReasonDetail,
  androidCaptureFailureReasonFromExitCode,
  androidCaptureFailureReasonFromHelperResult,
} from './snapshot-capture-failure-reason.ts';
import { execFailureDetails } from '@agent-device/host-kit/command';
import {
  parseInstrumentationRecords,
  readAndroidHelperStderrDiagnostic,
  readInstrumentationResultBoolean,
  readInstrumentationResultIntegerList,
  readInstrumentationResultNumber,
  readInstrumentationExitResult,
  isRefusedInstrumentationStart,
} from './instrumentation-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS,
  ANDROID_SNAPSHOT_HELPER_SESSION_MODE,
  ANDROID_SNAPSHOT_HELPER_SHORT_IDLE_TIMEOUT_MS,
  ANDROID_SNAPSHOT_HELPER_COMMAND_OVERHEAD_MS,
  ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS,
  ANDROID_SNAPSHOT_HELPER_OUTPUT_FORMAT,
  ANDROID_SNAPSHOT_HELPER_MAX_OUTPUT_BYTES,
  ANDROID_SNAPSHOT_HELPER_PACKAGE,
  ANDROID_SNAPSHOT_HELPER_PROTOCOL,
  ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_QUIET_MS,
  ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_TIMEOUT_MS,
} from './snapshot-helper-types.ts';
import type { AndroidSnapshotHelperSessionLaunch } from './snapshot-helper-session-protocol.ts';
import type {
  AndroidAdbExecutor,
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperCaptureOptions,
  AndroidSnapshotHelperMetadata,
  AndroidSnapshotHelperOutput,
} from './snapshot-helper-types.ts';
import type { AndroidAdbProvider } from './adb-executor.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import {
  androidHelperEpoch,
  retireCanceledAndroidSnapshotHelperCommand,
} from './snapshot-helper-retirement.ts';
import type { AndroidSnapshotHelperSessionHelperIdentity } from './snapshot-helper-session-lifecycle.ts';

type AndroidSnapshotHelperChunk = {
  index: number | undefined;
  count: number | undefined;
  payloadBase64: string;
};

export type AndroidSnapshotHelperResolvedCaptureOptions = {
  waitForIdleTimeoutMs: number;
  waitForIdleQuietMs: number;
  timeoutMs: number;
  commandTimeoutMs: number;
  maxDepth: number;
  maxNodes: number;
  packageName: string;
  runner: string;
  emitChunks?: boolean;
};

export function formatAndroidSnapshotHelperFailureReason(error: unknown): string {
  const normalized = normalizeError(error);
  const helperMessage = readHelperMessage(normalized.details?.helper);
  if (helperMessage && helperMessage !== normalized.message) {
    return `${normalized.message}: ${helperMessage}`;
  }
  if (helperMessage) return helperMessage;
  // The cause line comes from the same diagnostic the details carry: a helper stream can hold
  // snapshot text, so an unfiltered line must not become the reason (#4026).
  const stderr = readAndroidHelperStderrDiagnostic(normalized.details?.stderr)?.stderr;
  const firstLine = stderr?.split('\n').find((line) => line !== '');
  return firstLine ? `${normalized.message}: ${firstLine}` : normalized.message;
}

function readHelperMessage(helper: unknown): string | undefined {
  if (!helper || typeof helper !== 'object' || !('message' in helper)) return undefined;
  const message = String(helper.message).trim();
  return message && message !== 'null' ? message : undefined;
}

/** A one-shot capture is a launch of helper instrumentation, so it awaits the command's install check. */
export async function captureAndroidSnapshotWithHelper(
  options: AndroidSnapshotHelperCaptureOptions,
  installCheck: AndroidSnapshotHelperInstallCheck,
  checkAdmission?: () => void,
): Promise<AndroidSnapshotHelperOutput> {
  const epoch = androidHelperEpoch();
  const adb = await installCheck.forLaunch(options.adb, checkAdmission);
  const resolved = resolveAndroidSnapshotHelperCaptureOptions(options);
  const { deviceKey } = options;
  const owner = { epoch, revision: installCheck.revision() };
  let result: Awaited<ReturnType<AndroidSnapshotHelperCaptureOptions['adb']>>;
  try {
    result = await adb(
      buildAndroidSnapshotHelperArgs({
        ...resolved,
        waitForIdleTimeoutMs:
          options.idleWait === 'none'
            ? 0
            : options.idleWait === 'short'
              ? Math.min(
                  resolved.waitForIdleTimeoutMs,
                  ANDROID_SNAPSHOT_HELPER_SHORT_IDLE_TIMEOUT_MS,
                )
              : resolved.waitForIdleTimeoutMs,
      }),
      {
        allowFailure: true,
        timeoutMs: resolved.commandTimeoutMs,
        maxBuffer: ANDROID_SNAPSHOT_HELPER_MAX_OUTPUT_BYTES,
        signal: options.signal,
      },
    );
  } catch (error) {
    if (!options.signal?.aborted) throw withoutRawStreams(error);
    await retireCanceledAndroidSnapshotHelperCommand({
      ...owner,
      deviceKey,
      packageName: resolved.packageName,
      adb: options.adb,
      cause: error,
    });
    options.signal.throwIfAborted();
    throw withoutRawStreams(error);
  }
  if (options.signal?.aborted) {
    await retireCanceledAndroidSnapshotHelperCommand({
      ...owner,
      deviceKey,
      packageName: resolved.packageName,
      adb: options.adb,
      cause: options.signal.reason,
    });
    options.signal.throwIfAborted();
  }
  const output = readAndroidSnapshotHelperOutput(result);
  if (result.exitCode !== 0) {
    const instrumentation = readInstrumentationExitResult(result);
    throw new AppError(
      'COMMAND_FAILED',
      'Android snapshot helper failed',
      execFailureDetails(
        { stdout: '', stderr: '', exitCode: result.exitCode },
        {
          helper: output.metadata,
          instrumentation,
          ...androidHelperStderrDetails(result.stderr),
        },
      ),
    );
  }
  return output;
}

/**
 * The stderr fields a helper failure publishes on its details (#4026). The run's raw stderr can
 * carry snapshot text, so only the bounded, snapshot-content-free diagnostic crosses the boundary;
 * `stderrWithheldLines` records what was kept out.
 */
function androidHelperStderrDetails(stderr: string): Record<string, unknown> {
  const diagnostic = readAndroidHelperStderrDiagnostic(stderr);
  if (!diagnostic) return {};
  const { stderr: kept, withheldLines } = diagnostic;
  return {
    ...(kept !== undefined ? { stderr: kept } : {}),
    ...(withheldLines > 0 ? { stderrWithheldLines: withheldLines } : {}),
  };
}

/**
 * The one-shot run exited on its own after the system refused to start the helper (see
 * `isRefusedInstrumentationStart`), so no helper code ran on the device.
 */
export function isAndroidSnapshotHelperStartFailure(error: unknown): boolean {
  return error instanceof AppError && error.details?.androidSnapshotHelperStartRefused === true;
}

/**
 * An executor failure (a deadline, a spawn error) carries the helper's raw stdout, which can hold the
 * snapshot it was printing. It is replaced by the parsed instrumentation result, and the raw stderr
 * is replaced by the bounded, snapshot-content-free diagnostic (#4026); the typed failure metadata
 * stays.
 */
function withoutRawStreams(error: unknown): unknown {
  if (!(error instanceof AppError) || error.details?.stdout === undefined) return error;
  const { stdout, stderr, ...details } = error.details;
  return new AppError(
    error.code,
    error.message,
    {
      ...details,
      ...androidHelperStderrDetails(typeof stderr === 'string' ? stderr : ''),
      instrumentation: readInstrumentationExitResult({
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        exitCode: typeof details.exitCode === 'number' ? details.exitCode : null,
      }),
    },
    error.cause,
  );
}

/**
 * The single construction path for a helper call's capture options.
 *
 * A persistent session is keyed by the resolved options (see `createSessionIdentity`), so two
 * callers that build these fields apart would each restart the other's session instead of sharing
 * it. Snapshot capture and the gesture viewport read therefore build them here.
 */
export function buildAndroidSnapshotHelperCaptureOptions(params: {
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: AndroidSnapshotHelperArtifact;
  deviceKey: string;
  signal?: AbortSignal;
}): AndroidSnapshotHelperCaptureOptions {
  return {
    adb: params.adb,
    adbProvider: params.adbProvider,
    deviceKey: params.deviceKey,
    helperVersion: params.artifact.manifest.version,
    helperVersionCode: params.artifact.manifest.versionCode,
    helperSha256: params.artifact.manifest.sha256,
    packageName: params.artifact.manifest.packageName,
    instrumentationRunner: params.artifact.manifest.instrumentationRunner,
    waitForIdleTimeoutMs: ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_TIMEOUT_MS,
    timeoutMs: ANDROID_SNAPSHOT_HELPER_CAPTURE_TIMEOUT_MS,
    commandTimeoutMs: ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS,
    ...(params.signal ? { signal: params.signal } : {}),
  };
}

export function resolveAndroidSnapshotHelperCaptureOptions(
  options: AndroidSnapshotHelperCaptureOptions,
): AndroidSnapshotHelperResolvedCaptureOptions {
  const timeoutMs = withDefault(options.timeoutMs, 8_000);
  const packageName = withDefault(options.packageName, ANDROID_SNAPSHOT_HELPER_PACKAGE);
  return {
    waitForIdleTimeoutMs: withDefault(
      options.waitForIdleTimeoutMs,
      ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_TIMEOUT_MS,
    ),
    waitForIdleQuietMs: withDefault(
      options.waitForIdleQuietMs,
      ANDROID_SNAPSHOT_HELPER_WAIT_FOR_IDLE_QUIET_MS,
    ),
    timeoutMs,
    commandTimeoutMs: withDefault(
      options.commandTimeoutMs,
      timeoutMs + ANDROID_SNAPSHOT_HELPER_COMMAND_OVERHEAD_MS,
    ),
    maxDepth: withDefault(options.maxDepth, 128),
    // Declared residue (#1832): the helper caps the acquired tree device-side, BEFORE any projection
    // or scope resolution runs, so a scoped target past the cap vanishes with only the generic
    // `truncated` disclosure. Android acquisition is scope-blind (C2), so no hint can narrow it.
    maxNodes: withDefault(options.maxNodes, 5_000),
    packageName,
    runner: withDefault(options.instrumentationRunner, `${packageName}/.SnapshotInstrumentation`),
    ...(options.emitChunks !== undefined ? { emitChunks: options.emitChunks } : {}),
  };
}

function withDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

export function buildAndroidSnapshotHelperArgs(
  options: AndroidSnapshotHelperResolvedCaptureOptions,
  session?: AndroidSnapshotHelperSessionLaunch,
): readonly string[] {
  return deviceShellArgv('adb', 'shell', [
    'am',
    'instrument',
    '-w',
    '-e',
    'waitForIdleTimeoutMs',
    String(options.waitForIdleTimeoutMs),
    '-e',
    'waitForIdleQuietMs',
    String(options.waitForIdleQuietMs),
    '-e',
    'timeoutMs',
    String(options.timeoutMs),
    '-e',
    'maxDepth',
    String(options.maxDepth),
    '-e',
    'maxNodes',
    String(options.maxNodes),
    ...(options.emitChunks !== undefined ? ['-e', 'emitChunks', String(options.emitChunks)] : []),
    // Versioned activation (#4519): the session is named by its mode and socket, never by a TCP
    // port. A helper that predates the mode rejects the launch and opens no listener, so an
    // unverified build can never serve a session.
    ...(session?.socketName === undefined
      ? []
      : [
          '-e',
          'mode',
          ANDROID_SNAPSHOT_HELPER_SESSION_MODE,
          '-e',
          'sessionSocket',
          session.socketName,
        ]),
    options.runner,
  ]);
}

function readAndroidSnapshotHelperOutput(
  result: Awaited<ReturnType<AndroidSnapshotHelperCaptureOptions['adb']>>,
): AndroidSnapshotHelperOutput {
  try {
    // The helper can report structured ok=false details even when am exits non-zero.
    return parseAndroidSnapshotHelperOutput(`${result.stdout}\n${result.stderr}`);
  } catch (error) {
    // `am instrument` exits 0 after a helper that reported its own failure, so that report is the
    // answer: its message, metadata and typed reason stay, and the instrumentation result is added.
    if (error instanceof AppError && error.details?.helper) {
      throw new AppError(
        error.code,
        error.message,
        { ...error.details, instrumentation: readInstrumentationExitResult(result) },
        error.cause,
      );
    }
    // exec-guard-allow: reachable at exit 0 (helper output unparseable); the
    // message already branches on the exit code, and the raw stderr trio is not
    // spread because stderr crosses only as the filtered diagnostic below.
    // Stdout is not copied into the details: it can hold the snapshot the helper was printing.
    // The new `instrumentation` detail is parsed fields only; stderr is published only as the
    // bounded, snapshot-content-free diagnostic (#4026).
    const instrumentation = readInstrumentationExitResult(result);
    throw new AppError(
      'COMMAND_FAILED',
      result.exitCode === 0
        ? 'Android snapshot helper output could not be parsed'
        : 'Android snapshot helper failed before returning parseable output',
      {
        exitCode: result.exitCode,
        instrumentation,
        ...androidHelperStderrDetails(result.stderr),
        // Read only here, where adb returned the run's own exit: a deadline or a host failure throws
        // before this point, so it can never read as a refused start.
        ...(isRefusedInstrumentationStart(result)
          ? { androidSnapshotHelperStartRefused: true }
          : {}),
        ...androidCaptureFailureReasonDetail(
          androidCaptureFailureReasonFromExitCode(result.exitCode),
        ),
      },
      error,
    );
  }
}

export function parseAndroidSnapshotHelperOutput(output: string): AndroidSnapshotHelperOutput {
  const records = parseInstrumentationRecords(output);
  const finalResult = readFinalHelperResult(records.results);
  const xml = decodeHelperXml(collectHelperChunks(records.status), finalResult);

  return {
    xml,
    metadata: { ...readHelperMetadata(finalResult), transport: 'instrumentation' },
  };
}

function collectHelperChunks(records: Array<Record<string, string>>): AndroidSnapshotHelperChunk[] {
  const chunks: AndroidSnapshotHelperChunk[] = [];
  for (const record of records) {
    if (
      record.agentDeviceProtocol !== ANDROID_SNAPSHOT_HELPER_PROTOCOL ||
      record.outputFormat !== ANDROID_SNAPSHOT_HELPER_OUTPUT_FORMAT
    ) {
      continue;
    }
    const { payloadBase64 } = record;
    if (payloadBase64 === undefined) continue;
    chunks.push({
      index: readOptionalNumber(record.chunkIndex),
      count: readOptionalNumber(record.chunkCount),
      payloadBase64,
    });
  }
  return chunks;
}

function readFinalHelperResult(records: Array<Record<string, string>>): Record<string, string> {
  const finalResult = records.find(
    (record) => record.agentDeviceProtocol === ANDROID_SNAPSHOT_HELPER_PROTOCOL,
  );
  if (!finalResult) {
    throw new AppError('COMMAND_FAILED', 'Android snapshot helper did not return a final result');
  }
  if (finalResult.ok !== 'true') {
    throw new AppError('COMMAND_FAILED', readHelperErrorMessage(finalResult), {
      errorType: finalResult.errorType,
      helper: finalResult,
      ...androidCaptureFailureReasonDetail(
        androidCaptureFailureReasonFromHelperResult(finalResult),
      ),
    });
  }
  return finalResult;
}

function readHelperErrorMessage(finalResult: Record<string, string>): string {
  return finalResult.message && finalResult.message !== 'null'
    ? finalResult.message
    : finalResult.errorType || 'Android snapshot helper returned an error';
}

function decodeHelperXml(
  chunks: AndroidSnapshotHelperChunk[],
  finalResult: Record<string, string>,
): string {
  if (chunks.length === 0) {
    throw new AppError('COMMAND_FAILED', 'Android snapshot helper did not return XML chunks', {
      helper: finalResult,
    });
  }
  const chunkCount = validateChunkCount(chunks);
  const xml = Buffer.concat(
    readChunkPayloads(indexChunks(chunks, chunkCount), chunkCount),
  ).toString('utf8');
  if (!xml.includes('<hierarchy') || !xml.includes('</hierarchy>')) {
    throw new AppError('COMMAND_FAILED', 'Android snapshot helper output did not contain XML', {
      xmlLength: xml.length,
    });
  }
  return xml;
}

function validateChunkCount(chunks: AndroidSnapshotHelperChunk[]): number {
  const chunkCount = chunks[0]?.count ?? chunks.length;
  if (
    chunkCount < 1 ||
    chunks.length !== chunkCount ||
    chunks.some((chunk) => chunk.count !== chunkCount)
  ) {
    throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned incomplete XML chunks', {
      expectedChunks: chunkCount,
      actualChunks: chunks.length,
    });
  }
  return chunkCount;
}

function indexChunks(
  chunks: AndroidSnapshotHelperChunk[],
  chunkCount: number,
): Map<number, string> {
  const chunksByIndex = new Map<number, string>();
  for (const chunk of chunks) {
    if (chunk.index === undefined || chunk.index < 0 || chunk.index >= chunkCount) {
      throw new AppError('COMMAND_FAILED', 'Android snapshot helper returned invalid chunk index', {
        chunkIndex: chunk.index,
        expectedChunks: chunkCount,
      });
    }
    if (chunksByIndex.has(chunk.index)) {
      throw new AppError(
        'COMMAND_FAILED',
        'Android snapshot helper returned duplicate XML chunks',
        { chunkIndex: chunk.index },
      );
    }
    chunksByIndex.set(chunk.index, chunk.payloadBase64);
  }
  return chunksByIndex;
}

function readChunkPayloads(chunksByIndex: Map<number, string>, chunkCount: number): Buffer[] {
  const payloads: Buffer[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const payloadBase64 = chunksByIndex.get(index);
    if (payloadBase64 === undefined) {
      throw new AppError(
        'COMMAND_FAILED',
        'Android snapshot helper returned incomplete XML chunks',
        {
          missingChunkIndex: index,
          expectedChunks: chunkCount,
        },
      );
    }
    payloads.push(Buffer.from(payloadBase64, 'base64'));
  }
  return payloads;
}

function readHelperMetadata(finalResult: Record<string, string>): AndroidSnapshotHelperMetadata {
  return {
    helperApiVersion: finalResult.helperApiVersion,
    outputFormat: ANDROID_SNAPSHOT_HELPER_OUTPUT_FORMAT,
    waitForIdleTimeoutMs: readOptionalNumber(finalResult.waitForIdleTimeoutMs),
    waitForIdleQuietMs: readOptionalNumber(finalResult.waitForIdleQuietMs),
    timeoutMs: readOptionalNumber(finalResult.timeoutMs),
    maxDepth: readOptionalNumber(finalResult.maxDepth),
    maxNodes: readOptionalNumber(finalResult.maxNodes),
    rootPresent: readOptionalBoolean(finalResult.rootPresent),
    cacheInvalidated: readOptionalBoolean(finalResult.cacheInvalidated),
    captureMode: readOptionalCaptureMode(finalResult.captureMode),
    windowCount: readOptionalNumber(finalResult.windowCount),
    missingRootWindowTypes: readInstrumentationResultIntegerList(
      finalResult.missingRootWindowTypes,
    ),
    nodeCount: readOptionalNumber(finalResult.nodeCount),
    truncated: readOptionalBoolean(finalResult.truncated),
    elapsedMs: readOptionalNumber(finalResult.elapsedMs),
    pixelDensity: readOptionalNumber(finalResult.pixelDensity),
    displayWidth: readOptionalNumber(finalResult.displayWidth),
    displayHeight: readOptionalNumber(finalResult.displayHeight),
  };
}

function readOptionalCaptureMode(
  value: string | undefined,
): AndroidSnapshotHelperMetadata['captureMode'] {
  return value === 'interactive-windows' || value === 'active-window' ? value : undefined;
}

const readOptionalNumber = readInstrumentationResultNumber;
const readOptionalBoolean = readInstrumentationResultBoolean;

// Persistent capture is an optimization before the required one-shot path. Its native budget only
// bounds the UiAutomation connect wait, so it stays short: a wedged connection must leave time for
// a clean fallback. The traversal itself is unbounded device-side and gets its own share of the
// helper-command budget (`resolveAndroidSnapshotHelperSessionBudgetMs`) rather than a fixed guess.
const SESSION_CAPTURE_TIMEOUT_MS = 2_000;
const SESSION_REQUEST_OVERHEAD_MS = 3_000;

export function createSessionIdentity(
  build: { deviceKey: string } & AndroidSnapshotHelperSessionHelperIdentity,
  resolved: AndroidSnapshotHelperResolvedCaptureOptions,
): string {
  return JSON.stringify({
    ...build,
    waitForIdleTimeoutMs: resolved.waitForIdleTimeoutMs,
    waitForIdleQuietMs: resolved.waitForIdleQuietMs,
    timeoutMs: resolved.timeoutMs,
    maxDepth: resolved.maxDepth,
    maxNodes: resolved.maxNodes,
  });
}

/**
 * The budgets a session command runs under. `timeoutMs` is the device-side UiAutomation connect
 * wait and stays capture-sized; `commandTimeoutMs` is the transport deadline the socket request
 * waits for, and it is the session's share of the helper-command budget. Deriving that deadline from
 * the connect wait instead (connect wait plus a fixed overhead, 5 s) is what made a screen that
 * merely captures slowly look wedged (tester-army/e2e#841): a React Native debug build repainting a
 * list every second answers ~500 accessibility nodes in 3-12 s, every such capture fell off the
 * session into force-stop, one-shot instrumentation and a restart, and a 3 s read cost 20-40 s.
 */
export function resolveAndroidSnapshotHelperSessionCaptureOptions(
  resolved: AndroidSnapshotHelperResolvedCaptureOptions,
): AndroidSnapshotHelperResolvedCaptureOptions {
  return {
    ...resolved,
    timeoutMs: Math.min(resolved.timeoutMs, SESSION_CAPTURE_TIMEOUT_MS),
    commandTimeoutMs: resolveAndroidSnapshotHelperSessionBudgetMs(resolved.commandTimeoutMs),
  };
}

/**
 * What one session command (a start, a capture) gets out of the helper-command budget it was built
 * with: half of it, so a helper that answers later than a capture-sized guess allows is not pushed
 * off the persistent path, while the one-shot transport that answers a failed session command keeps
 * the other half. Never less than one session command is worth, never more than the budget.
 * Production builds that budget from `ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS` (30 s today, so
 * 15 s here) rather than from the CLI's `--timeout`, whose deadline reaches the wait as an abort.
 */
export function resolveAndroidSnapshotHelperSessionBudgetMs(commandTimeoutMs: number): number {
  return Math.min(
    commandTimeoutMs,
    Math.max(
      Math.floor(commandTimeoutMs / 2),
      SESSION_CAPTURE_TIMEOUT_MS + SESSION_REQUEST_OVERHEAD_MS,
    ),
  );
}
