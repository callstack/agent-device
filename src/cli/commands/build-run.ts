import { randomUUID } from 'node:crypto';
import type { CliFlags } from '@agent-device/contracts/command';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { makeHostTemporaryDirectory, removeHostPath } from '@agent-device/host-kit/host-file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { pluginBuilder } from '@agent-device/plugins/connection';
import type { BuildContext, BuildSupport } from '@agent-device/plugins/contract';
import { writeStderr } from '../process-exit.ts';
import type { Preview } from './build-source.ts';

const BUILD_JOB_REASONS = {
  // Specify the builder, iOS platform and a positive vendor time limit.
  options: { reason: 'build_invalid_options' },
  // Name an environment variable that holds the build account key.
  key: { reason: 'build_key_required' },
  // The installed provider does not supply a builder.
  provider: { reason: 'build_provider_unavailable' },
  // The client cannot verify the result. No build was requested.
  verifier: { reason: 'build_verifier_unavailable' },
  // The provider did not confirm the end of compute. Check the build and job IDs.
  uncertain: { reason: 'build_end_unconfirmed' },
  // The client could not prepare a private download directory.
  output: { reason: 'build_output_unavailable' },
  // Compute ended but the build or download failed.
  failed: { reason: 'build_run_failed' },
  // The caller canceled the build and the provider confirmed the end of compute.
  canceled: { reason: 'build_canceled' },
} as const satisfies ReasonTable<'build'>;

type Job = { state: 'not-started' } | { state: 'running' | 'ended'; id: string; url?: string };
export type VerifyBuild = (path: string, outDir: string, signal: AbortSignal) => Promise<void>;

async function waitForBuild(signal: AbortSignal, run: () => ReturnType<BuildSupport['run']>) {
  let timer: NodeJS.Timeout | undefined;
  const { promise, reject } = Promise.withResolvers<never>();
  const cancel = () => {
    timer = setTimeout(reject, 3000);
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([run(), promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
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

export async function approvedBuild(
  flags: CliFlags,
  env: NodeJS.ProcessEnv,
  preview: Preview,
  sourceDir: string,
  signal: AbortSignal,
  verify?: VerifyBuild,
) {
  const { builder, platform, maxBuildMinutes: maxMinutes, buildKeyEnv } = flags;
  if (!flags.sendSource || !builder || platform !== 'ios' || !maxMinutes)
    throw new AppError(
      'INVALID_ARGS',
      'Specify --builder, --platform ios, --max-build-minutes and --send-source.',
      BUILD_JOB_REASONS.options,
    );
  const key = accountKey(env, buildKeyEnv);
  const build = await pluginBuilder(builder, env).catch(() => undefined);
  if (!build)
    throw new AppError(
      'INVALID_ARGS',
      'No installed builder for this provider.',
      BUILD_JOB_REASONS.provider,
    );
  if (!verify)
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'App verification unavailable. Nothing sent.',
      BUILD_JOB_REASONS.verifier,
    );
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
    const output = await waitForBuild(signal, () => build.run(request, context)).catch(
      () => undefined,
    );
    const job = current();
    if (!output || job.state !== 'ended' || signal.aborted)
      throw jobFailure(job, buildId, signal.aborted, preview);
    await verify(output.artifactPath, outDir, signal);
    return { buildId, job };
  } finally {
    await removeHostPath(outDir).catch(() =>
      writeStderr(`Warning: Could not remove ${JSON.stringify(outDir)}.\n`),
    );
  }
}

function jobFailure(job: Job, buildId: string, canceled: boolean, preview: Preview) {
  const omitted = preview.omitted.map((f) => f.path);
  const status = job.state === 'ended' ? (canceled ? 'canceled' : 'failed') : 'uncertain';
  const warning =
    job.state === 'not-started'
      ? 'A job may exist and still be running.'
      : job.state === 'running'
        ? `Job ${job.id} may still be running.`
        : `Job ${job.id} ended.`;
  const files = omitted.length ? ' Omitted tracked files: ' + JSON.stringify(omitted) : '';
  return new AppError(
    'COMMAND_FAILED',
    `Build ${buildId} ${canceled ? 'canceled' : 'failed'}. ${warning}${files}`,
    { ...BUILD_JOB_REASONS[status], buildId, job, omitted },
  );
}
