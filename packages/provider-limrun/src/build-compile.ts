import path from 'node:path';
import type Limrun from '@limrun/api';
import type { BuildContext, MachineBuildRequest } from 'agent-device/plugins';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import { hideLiterals, linesToHide } from '@agent-device/kernel/redaction';
import {
  createInstanceRecordScrubber,
  instanceSecrets,
  safeTerminationReason,
} from './error-text.ts';

export const BUILD = {
  // Clear LIMRUN_CUSTOM_HEADERS so the SDK cannot override the selected build account.
  headers: { reason: 'limrun_build_custom_headers' },
  // Limrun returned no usable machine ID. Check the build ID before retrying.
  id: { reason: 'limrun_build_missing_id' },
  // The Xcode machine reached the hard time limit. Increase --max-build-minutes to retry.
  limit: { reason: 'limrun_build_time_limit' },
  // The machine stopped or the SDK stopped receiving build results.
  stopped: { reason: 'limrun_build_stopped' },
  // The Xcode workspace could not sync or compile the project.
  compile: { reason: 'limrun_build_failed' },
  // The machine did not select the version of --xcode. Name an installed version, or remove --xcode.
  xcode: { reason: 'limrun_build_xcode_unavailable' },
  // The build account needs permission to upload and download the app.
  asset: { reason: 'limrun_build_asset_unavailable' },
  // The build passed, but the machine has no single app to return. Name the app's scheme with --scheme.
  app: { reason: 'limrun_build_app_not_found' },
} as const satisfies ReasonTable<'limrun'>;

export type XcodeClient = Awaited<ReturnType<Limrun['xcodeInstances']['createClient']>>;
type XcodeProjectConfig = NonNullable<Parameters<XcodeClient['xcodebuild']>[0]>;
type XcodeBuildOptions = NonNullable<Parameters<XcodeClient['xcodebuild']>[1]>;

const MAX_HELD_CHARACTERS = 4 * 1024 * 1024;

function buildDiagnostics(secrets: (string | undefined)[], hidden: string[]) {
  const errors = new Set<string>();
  let tail = '';
  let remaining = 4000;
  let overflow = false;
  let refusal: AppError | undefined;
  function collect(redacted: string) {
    const line = redacted
      .replaceAll('/Users/limrun/work/source/', '')
      .replaceAll('/Users/limrun/work/', '');
    if (!line) return;
    tail = (tail ? tail + '\n' + line : line).slice(-4000);
    if (remaining <= 0 || errors.size >= 20 || !/error:|^\s*\[x\]\s/i.test(line)) return;
    const message = line.trim();
    if (errors.has(message)) return;
    errors.add(message.slice(0, remaining));
    remaining -= message.length + 1;
  }

  // The SDK forwards SSE records. Join fragments through a newline, but preserve
  // record boundaries for Xcode output that never supplies line terminators.
  function stream() {
    const records: string[] = [];
    let length = 0;
    const scrubber = createInstanceRecordScrubber(secrets, collect);
    function flush() {
      for (const record of records) scrubber.push(record);
      records.length = length = 0;
    }
    function append(chunk: string) {
      const parts = chunk.split(/\r\n?|\n/);
      const last = parts.pop()!;
      for (const part of parts) {
        scrubber.push(records.join('') + part);
        scrubber.flush();
        records.length = length = 0;
      }
      if (!last) return;
      records.push(last);
      length += last.length;
      if (length >= 8192) flush();
    }
    // One record can carry only a part of a value, so the output waits until the build ends.
    let held = '';
    function hold(record: string) {
      overflow ||= held.length + record.length > MAX_HELD_CHARACTERS;
      if (!overflow) held += record + '\0';
    }
    return {
      append: hidden.length ? hold : append,
      flush() {
        if (held) hideLiterals(held, hidden).split('\0').forEach(append);
        flush();
        scrubber.flush();
      },
    };
  }
  const stdout = stream();
  const stderr = stream();
  return {
    stdout: stdout.append,
    stderr: stderr.append,
    caught(error: unknown) {
      if (error instanceof AppError && error.details?.reason === BUILD.xcode.reason)
        refusal = error;
      else if (error instanceof Error) stderr.append('\n' + error.message);
    },
    failure() {
      if (refusal) return refusal;
      if (overflow)
        return new AppError(
          'COMMAND_FAILED',
          'Xcode build failed. Its output is too long to hide the values of --env, so it is not shown. Print less from the build scripts.',
          BUILD.compile,
        );
      stdout.flush();
      stderr.flush();
      const message = errors.size ? [...errors].join('\n') : tail;
      return new AppError('COMMAND_FAILED', `Xcode build failed. ${message}`, BUILD.compile);
    },
  };
}

async function selectXcode(xcode: XcodeClient, version: string, secrets: (string | undefined)[]) {
  try {
    return (await xcode.setXcode(version)).bound.version;
  } catch (error) {
    const installed = await xcode.getXcode().then(
      (status) => ` Installed: ${status.installed.map((x) => x.version).join(', ')}.`,
      () => '',
    );
    const cause = safeTerminationReason(errorMessage(error), secrets);
    const message = `The build machine did not select Xcode ${version}.${installed} ${cause}`;
    throw new AppError('COMMAND_FAILED', message, BUILD.xcode);
  }
}

type CompileOptions = {
  connect(): Promise<XcodeClient>;
  request: MachineBuildRequest;
  context: Pick<BuildContext, 'signal' | 'stage' | 'log' | 'variables'>;
  secrets: (string | undefined)[];
  project: XcodeProjectConfig;
  options?: XcodeBuildOptions;
  /** Runs on the machine between the sync and the compile. */
  beforeCompile?(xcode: XcodeClient): Promise<void>;
  /** Lets the machine's owner replace a failure with the reason the machine ended. */
  explain?(interrupted: string | undefined): Promise<void>;
};

/** Syncs the staged source and compiles it. The caller owns the machine. */
export async function compileProject(build: CompileOptions) {
  const { request, context, secrets, project } = build;
  const variables = Object.entries(context.variables ?? {});
  const lines = linesToHide(variables.map(([, value]) => value));
  // Hidden in one pass: a value inside a secret must not leave the rest of the secret.
  const hidden = lines.length ? [...lines, ...instanceSecrets(secrets)] : [];
  // The machine gives these only to dependency install, project generation and compile.
  const env = variables.map(([name, value]) => `${name}=${value}`);
  const options = env.length ? { ...build.options, env } : build.options;
  const { signal, log } = context;
  const diagnostics = buildDiagnostics(secrets, hidden);
  let interrupted: string | undefined;
  try {
    const xcode = await build.connect();
    const xcodeVersion =
      request.xcodeVersion && (await selectXcode(xcode, request.xcodeVersion, secrets));
    signal.throwIfAborted();
    context.stage?.('uploading');
    await xcode.sync(request.sourceDir, {
      watch: false,
      install: false,
      include: () => true,
      rootName: 'source',
      basisCacheDir: path.join(request.outDir, 'sync'),
    });
    signal.throwIfAborted();
    log('Source sent.');
    await build.beforeCompile?.(xcode);
    context.stage?.('compiling');
    log('Compiling app.');
    const job = xcode.xcodebuild({ ...project, sdk: 'iphonesimulator' }, options);
    const kill = () => {
      void job.kill().catch(() => {});
    };
    signal.addEventListener('abort', kill, { once: true });
    try {
      job.stderr.on('data', diagnostics.stderr);
      job.stdout.on('data', diagnostics.stdout);
      const result = await job;
      if (result.incomplete || result.timedOut)
        interrupted = safeTerminationReason(
          hideLiterals(
            result.incomplete?.message ?? 'The SDK timed out waiting for the build.',
            hidden,
          ),
          secrets,
        );
      else if (result.status === 'SUCCEEDED' && result.exitCode === 0)
        return { xcode, xcodeVersion };
    } finally {
      signal.removeEventListener('abort', kill);
    }
  } catch (error) {
    signal.throwIfAborted();
    diagnostics.caught(error);
  }
  signal.throwIfAborted();
  context.stage?.();
  await build.explain?.(interrupted);
  if (interrupted) throw new AppError('COMMAND_FAILED', interrupted, BUILD.stopped);
  throw diagnostics.failure();
}
