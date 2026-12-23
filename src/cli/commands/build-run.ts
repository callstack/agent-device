import { randomUUID } from 'node:crypto';
import type { CliFlags } from '@agent-device/contracts/command';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { makeHostTemporaryDirectory } from '@agent-device/host-kit/host-file';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { prepareVerification } from './build-verify.ts';
import { pluginBuilder } from '@agent-device/plugins/connection';
import type { BuildContext, BuildSupport } from '@agent-device/plugins/contract';
import { writeStderr } from '../process-exit.ts';
import { removeBuildFolder, type BuildCleanup, type Preview } from './build-source.ts';

const BUILD_JOB_REASONS = {
  // Specify --send-source, a builder, iOS and a positive vendor time limit.
  options: { reason: 'build_invalid_options' },
  // Name an environment variable that holds the build account key.
  key: { reason: 'build_key_required' },
  // The selected provider has no installed builder.
  provider: { reason: 'build_provider_unavailable' },
  // The selected plugin could not load. Check pluginReason.
  load: { reason: 'build_plugin_load_failed' },
  // The provider refused the request before starting a job. Check pluginReason.
  refused: { reason: 'build_not_started' },
  // The provider did not confirm the end of compute. Check the build and job IDs. The vendor still enforces the time limit.
  uncertain: { reason: 'build_end_unconfirmed' },
  // The client could not prepare a private download directory.
  output: { reason: 'build_output_unavailable' },
  // Compute ended but the build or download failed.
  failed: { reason: 'build_run_failed' },
  // The caller canceled before submission or after compute stopped.
  canceled: { reason: 'build_canceled' },
} as const satisfies ReasonTable<'build'>;

type Job = { state: 'not-started' } | { state: 'running' | 'ended'; id: string; url?: string };

async function waitForBuild(
  signal: AbortSignal,
  cleanup: BuildCleanup,
  run: () => ReturnType<BuildSupport['run']>,
) {
  const { promise, resolve, reject } = Promise.withResolvers<
    Awaited<ReturnType<typeof run>> | undefined
  >();
  const cancel = () => resolve(undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const work = run();
    void work.then(resolve, reject);
    const output = await promise;
    if (output) return output;
    if ((await settleWithin(() => work, 3000)).kind === 'deadline') cleanup.pending = work;
    throw signal.reason;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function pluginFailure(error: unknown, key: string) {
  const clean = (text: string) => text.replaceAll(key, '[redacted]').slice(0, 4096);
  const message = clean(errorMessage(error));
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  const cause =
    error instanceof Error && error.message === message
      ? error
      : new Error(message, { cause: error });
  return { message, cause, pluginReason: typeof reason === 'string' ? clean(reason) : undefined };
}

function jobProgress(key: string) {
  let job: Job = { state: 'not-started' };
  const clean = (line: string) => line.replaceAll(key, '[redacted]');
  const log = (line: string) => writeStderr(clean(line) + '\n');
  const callbacks: Pick<BuildContext, 'log' | 'started' | 'ended'> = {
    log,
    started({ id, url }) {
      if (job.state !== 'not-started' || !id.trim()) throw new Error('Invalid build start');
      job = { state: 'running', id: clean(id), url: url && clean(url) };
      log(`Job ${job.id}`);
    },
    ended() {
      if (job.state !== 'running') throw new Error('Invalid build end');
      job = { ...job, state: 'ended' };
    },
  };
  return { callbacks, current: () => job };
}

function accountKey(env: NodeJS.ProcessEnv, buildKeyEnv?: string) {
  const key =
    buildKeyEnv && /^[a-z_][a-z0-9_]*$/i.test(buildKeyEnv) && Object.hasOwn(env, buildKeyEnv)
      ? env[buildKeyEnv]
      : undefined;
  if (!key?.trim())
    throw new AppError(
      'INVALID_ARGS',
      'Name the build account key with --build-key-env <name>.',
      BUILD_JOB_REASONS.key,
    );
  registerDiagnosticSensitiveValue(key);
  return key;
}

export function checkBuildPlatform(flags: CliFlags) {
  if (flags.platform && flags.platform !== 'ios')
    throw new AppError(
      'INVALID_ARGS',
      'Build supports --platform ios only.',
      BUILD_JOB_REASONS.options,
    );
}

export async function approvedBuild(
  flags: CliFlags,
  env: NodeJS.ProcessEnv,
  preview: Preview,
  sourceDir: string,
  signal: AbortSignal,
  client: AgentDeviceClient | null,
  approval: string,
  cleanup: BuildCleanup,
) {
  const { builder, platform, maxBuildMinutes: maxMinutes, buildKeyEnv } = flags;
  if (!flags.sendSource || !builder || platform !== 'ios' || !maxMinutes)
    throw new AppError(
      'INVALID_ARGS',
      'Specify --builder, --platform ios, --max-build-minutes and --send-source.',
      BUILD_JOB_REASONS.options,
    );
  const key = accountKey(env, buildKeyEnv);
  const build = await pluginBuilder(builder, env).catch((error: unknown) => {
    const { message, cause, pluginReason } = pluginFailure(error, key);
    throw new AppError(
      'COMMAND_FAILED',
      `Could not load builder ${builder}. ${message}`,
      { ...BUILD_JOB_REASONS.load, pluginReason },
      cause,
    );
  });
  if (!build)
    throw new AppError(
      'INVALID_ARGS',
      'No installed builder for this provider.',
      BUILD_JOB_REASONS.provider,
    );
  const verify = await prepareVerification(client, flags, signal);
  const buildId = randomUUID();
  const { callbacks, current } = jobProgress(key);
  const outDir = await makeHostTemporaryDirectory('agent-device-output-').catch(() => {
    throw new AppError(
      'COMMAND_FAILED',
      'Could not create the private output directory.',
      BUILD_JOB_REASONS.output,
    );
  });
  try {
    if (signal.aborted)
      throw new AppError(
        'COMMAND_FAILED',
        'Build canceled before submission.',
        BUILD_JOB_REASONS.canceled,
      );
    callbacks.log(approval);
    callbacks.log(`Build ${buildId}`);
    const request = {
      buildId,
      sourceDir,
      projectDir: preview.projectDir,
      platform,
      maxMinutes,
      target: flags.scheme,
      configuration: flags.configuration,
      outDir,
    } as const;
    const context = { ...callbacks, env: { AGENT_DEVICE_BUILD_KEY: key }, signal };
    const output = await waitForBuild(signal, cleanup, () => build.run(request, context)).catch(
      (error: unknown) => {
        const failure = pluginFailure(error, key);
        if (
          current().state === 'not-started' &&
          error instanceof AppError &&
          error.details?.dispatched === 'no'
        )
          throw new AppError(
            error.code,
            `No build was started. ${failure.message}`,
            {
              ...BUILD_JOB_REASONS.refused,
              pluginReason: failure.pluginReason,
              dispatched: 'no',
            },
            failure.cause,
          );
        throw jobFailure(current(), buildId, maxMinutes, signal.aborted, preview, failure);
      },
    );
    const job = current();
    if (signal.aborted)
      throw jobFailure(job, buildId, maxMinutes, true, preview, pluginFailure(signal.reason, key));
    const warning =
      job.state === 'ended' ? undefined : `Build ${buildId}. ${jobStatus(job, maxMinutes)}`;
    if (warning) callbacks.log(warning);
    const result = await verify(output.artifactPath, outDir, { buildId, job, warning });
    return { buildId, job, warning, ...result };
  } finally {
    await removeBuildFolder(outDir, cleanup);
  }
}

function jobStatus(job: Job, maxMinutes: number) {
  if (job.state === 'ended') return `Job ${job.id} ended.`;
  const status =
    job.state === 'not-started'
      ? 'A job may exist and still be running.'
      : `Job ${job.id} may still be running.`;
  return `${status} It stops after at most ${maxMinutes} minute${maxMinutes === 1 ? '' : 's'}.`;
}

function jobFailure(
  job: Job,
  buildId: string,
  maxMinutes: number,
  canceled: boolean,
  preview: Preview,
  failure: ReturnType<typeof pluginFailure>,
) {
  const omitted = preview.omitted.map((f) => f.path);
  const status = job.state === 'ended' ? (canceled ? 'canceled' : 'failed') : 'uncertain';
  const files = omitted.length ? ' Omitted tracked files: ' + JSON.stringify(omitted) : '';
  return new AppError(
    'COMMAND_FAILED',
    `Build ${buildId} ${canceled ? 'canceled' : 'failed'}. ${jobStatus(job, maxMinutes)} ${failure.message}${files}`,
    { ...BUILD_JOB_REASONS[status], buildId, job, omitted, pluginReason: failure.pluginReason },
    failure.cause,
  );
}
