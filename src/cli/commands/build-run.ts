import { randomUUID } from 'node:crypto';
import type { DeviceSelector } from '@agent-device/kernel/device';
import type { CliFlags } from '@agent-device/contracts/command';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { loadProviderPlugin } from '../connection/provider-policy.ts';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { installCommand, keepDownload, prepareVerification, VERIFICATION } from './build-verify.ts';
import type { BuildContext, BuildSupport } from '@agent-device/plugins/contract';
import { writeStderr } from '../process-exit.ts';
import type { BuildTimings } from './build-timings.ts';
import type { BuildCleanup, Preview } from './build-source.ts';

export const JOB = {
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
  // Compute ended but the build or download failed.
  failed: { reason: 'build_run_failed' },
} as const satisfies ReasonTable<'build'>;

const CANCEL_GRACE_MS = 10_000;

type Job = { state: 'unknown' } | { state: 'running' | 'ended'; id: string };
export type BuildFacts = { buildId: string; job: Job; warning: string | undefined };

async function waitForBuild(
  signal: AbortSignal,
  cleanup: BuildCleanup,
  run: () => ReturnType<BuildSupport['run']>,
) {
  const { promise, resolve, reject } = Promise.withResolvers<
    Awaited<ReturnType<typeof run>> | undefined
  >();
  const cancel = () => {
    writeStderr(
      `Waiting up to ${CANCEL_GRACE_MS / 1000} seconds for build cancellation confirmation. Press Ctrl-C again to stop waiting.\n`,
    );
    resolve(undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const work = run();
    void work.then(resolve, reject);
    const output = await promise;
    if (output) return output;
    const grace = await settleWithin(() => work, CANCEL_GRACE_MS);
    if (grace.kind === 'settled') return grace.value;
    cleanup.pending = work;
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
  let job: Job = { state: 'unknown' };
  const clean = (line: string) => line.replaceAll(key, '[redacted]');
  const log = (line: string) => writeStderr(clean(line) + '\n');
  const callbacks: Pick<BuildContext, 'log' | 'started' | 'ended'> = {
    log,
    started({ id }) {
      if (job.state !== 'unknown' || !id.trim()) throw new Error('Invalid build start');
      job = { state: 'running', id: clean(id) };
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
      JOB.key,
    );
  registerDiagnosticSensitiveValue(key);
  return key;
}

export function checkBuildPlatform(flags: CliFlags) {
  if (flags.platform && flags.platform !== 'ios')
    throw new AppError('INVALID_ARGS', 'Build supports --platform ios only.', JOB.options);
}

async function resolveBuilder(builder: string, env: NodeJS.ProcessEnv, key: string) {
  const lookup = await loadProviderPlugin(builder, env);
  if (lookup.kind === 'ready') return lookup.build;
  if (lookup.kind === 'no-builder')
    throw new AppError('INVALID_ARGS', `The ${builder} plugin does not support builds.`, {
      ...JOB.provider,
      hint: 'Run agent-device plugins list and update the plugin, or choose a builder that supports builds.',
    });
  const policy = lookup.catalogError();
  const list = 'Run agent-device plugins list --json to see why a plugin is missing or failed.';
  if (lookup.kind === 'load-failed') {
    const { message, cause, pluginReason } = pluginFailure(lookup.error, key);
    const text = `Could not load builder ${builder}. ${message}`;
    const hint = policy?.details?.hint ?? list;
    throw new AppError('COMMAND_FAILED', text, { ...JOB.load, pluginReason, hint }, cause);
  }
  if (lookup.kind === 'unavailable') throw policy;
  const hint = [policy?.details?.hint, list].filter(Boolean).join('\n');
  throw new AppError(
    policy?.code ?? 'INVALID_ARGS',
    policy?.message ?? 'No installed builder for this provider.',
    { ...(policy?.details ?? JOB.provider), hint },
  );
}

export type ApprovedBuild = {
  cloudSelectors?: DeviceSelector;
  flags: CliFlags;
  env: NodeJS.ProcessEnv;
  preview: Preview;
  sourceDir: string;
  signal: AbortSignal;
  client: AgentDeviceClient;
  approval: string;
  cleanup: BuildCleanup;
  timings: BuildTimings;
};

export async function approvedBuild(options: ApprovedBuild) {
  const { flags, env, preview, sourceDir, signal, approval, cleanup, timings } = options;
  const { builder, platform, maxBuildMinutes: maxMinutes, buildKeyEnv } = flags;
  if (!builder || platform !== 'ios' || !maxMinutes)
    throw new AppError(
      'INVALID_ARGS',
      'Specify --builder, --platform ios, --max-build-minutes and --send-source.',
      JOB.options,
    );
  const key = accountKey(env, buildKeyEnv);
  const build = await resolveBuilder(builder, env, key);
  const plan = await prepareVerification(options);
  const buildId = randomUUID();
  const { callbacks, current } = jobProgress(key);
  if (signal.aborted)
    throw new AppError('COMMAND_FAILED', 'Build canceled.', VERIFICATION.canceled);
  const next =
    plan.kind === 'install'
      ? 'Will install on the selected simulator.'
      : `${plan.reason} Will save the app without installing it.`;
  callbacks.log(`${approval} ${next}`);
  callbacks.log(`Build ${buildId}`);
  const request = {
    buildId,
    sourceDir,
    projectDir: preview.projectDir,
    platform,
    maxMinutes,
    target: flags.scheme,
    configuration: flags.configuration,
    outDir: cleanup.outDir,
  } as const;
  const context = {
    ...callbacks,
    stage: timings.pluginStage,
    env: { AGENT_DEVICE_BUILD_KEY: key },
    signal,
  };
  const run = () =>
    waitForBuild(signal, cleanup, async () => {
      signal.addEventListener('abort', timings.endBuilder, { once: true });
      try {
        return await build.run(request, context);
      } finally {
        signal.removeEventListener('abort', timings.endBuilder);
        timings.endBuilder();
      }
    });
  const output = await run().catch((error: unknown) => {
    const failure = pluginFailure(error, key);
    if (
      current().state === 'unknown' &&
      error instanceof AppError &&
      error.details?.dispatched === 'no'
    )
      throw new AppError(
        error.code,
        signal.aborted
          ? 'Build canceled before dispatch.'
          : `No build was started. ${failure.message}`,
        {
          ...(signal.aborted ? VERIFICATION.canceled : JOB.refused),
          job: { state: 'not-started' },
          pluginReason: failure.pluginReason,
          dispatched: 'no',
        },
        failure.cause,
      );
    throw jobFailure(current(), buildId, maxMinutes, signal.aborted, preview, failure);
  });
  const job = current();
  const warning =
    job.state === 'ended' ? undefined : `Build ${buildId}. ${jobStatus(job, maxMinutes)}`;
  if (warning) callbacks.log(warning);
  const facts = { buildId, job, warning };
  const artifactPath = await keepDownload(output.artifactPath, cleanup.outDir, facts);
  if (plan.kind === 'save') {
    cleanup.keep = true;
    const hint = installCommand(artifactPath, flags);
    if (signal.aborted)
      throw new AppError('COMMAND_FAILED', `Build canceled after download. Kept ${artifactPath}`, {
        ...facts,
        ...VERIFICATION.canceled,
        stage: 'built',
        artifactPath,
        hint,
      });
    return {
      ...facts,
      stage: 'built' as const,
      artifactPath,
      installCommand: hint,
      message: 'The app was not installed or opened.',
    };
  }
  return { ...facts, ...(await plan.verify(artifactPath, cleanup, facts)) };
}

function jobStatus(job: Job, maxMinutes: number) {
  if (job.state === 'ended') return `Job ${job.id} ended.`;
  const status =
    job.state === 'unknown'
      ? 'A job may exist and still be running.'
      : `Job ${job.id} may still be running.`;
  return `${status} The build limit is ${maxMinutes} minute${maxMinutes === 1 ? '' : 's'}. Queueing and preparation can add time.`;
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
  const reason =
    job.state !== 'ended' ? JOB.uncertain : canceled ? VERIFICATION.canceled : JOB.failed;
  const status =
    canceled && job.state !== 'ended'
      ? `Cancellation requested for build ${buildId}.`
      : `Build ${buildId} ${canceled ? 'canceled' : 'failed'}.`;
  const files = omitted.length ? ' Omitted tracked files: ' + JSON.stringify(omitted) : '';
  return new AppError(
    'COMMAND_FAILED',
    `${status} ${jobStatus(job, maxMinutes)} ${failure.message}${files}`,
    {
      ...reason,
      buildId,
      job,
      omitted,
      pluginReason: failure.pluginReason,
    },
    failure.cause,
  );
}
