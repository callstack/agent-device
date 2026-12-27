import { randomUUID } from 'node:crypto';
import type { DeviceSelector } from '@agent-device/kernel/device';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { loadProviderPlugin } from '../connection/provider-policy.ts';
import { resolveHostedCloudAccess } from '../connection/cloud-access.ts';
import { buildApi, buildMachine, quoteBuild, renderQuote } from '../connection/cloud-build.ts';
import { parseMaxUsdMicros } from '../connection/cloud-session-api.ts';
import { ensureDeviceRouterPlugins } from '../connection/device-router-plugins.ts';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  AppError,
  asAppError,
  discloseDispatch,
  errorMessage,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { installCommand, keepDownload, prepareVerification, VERIFICATION } from './build-verify.ts';
import type { BuildContext, BuildSupport } from '@agent-device/plugins/contract';
import { writeStderr } from '../process-exit.ts';
import type { BuildTimings } from './build-timings.ts';
import type { BuildCleanup, Preview } from './build-source.ts';

export const JOB = {
  // Specify iOS. To use your own build account, also specify a builder, its key and a positive vendor time limit.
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

export function buildSecrets() {
  const values = new Set<string>();
  return {
    add(value: string) {
      registerDiagnosticSensitiveValue(value);
      values.add(value);
    },
    redact: (text: string) =>
      [...values].reduce((clean, value) => clean.replaceAll(value, '[redacted]'), text),
  };
}
type Secrets = ReturnType<typeof buildSecrets>;

function pluginFailure(error: unknown, { redact }: Secrets) {
  const clean = (text: string) => redact(text).slice(0, 4096);
  const message = clean(errorMessage(error));
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  const cause =
    error instanceof Error && error.message === message
      ? error
      : new Error(message, { cause: error });
  return { message, cause, pluginReason: typeof reason === 'string' ? clean(reason) : undefined };
}

function jobProgress({ redact: clean }: Secrets) {
  let job: Job = { state: 'unknown' };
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
  return key;
}

export function checkBuildPlatform(flags: CliFlags) {
  if (flags.platform && flags.platform !== 'ios')
    throw new AppError('INVALID_ARGS', 'Build supports --platform ios only.', JOB.options);
}

async function resolveBuilder(builder: string, env: NodeJS.ProcessEnv, secrets: Secrets) {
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
    const { message, cause, pluginReason } = pluginFailure(lookup.error, secrets);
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

/** Where an approved build runs: the caller's own build account, or a DeviceRouter machine. */
type SelectedBuilder = {
  run: BuildSupport['run'];
  maxMinutes: number;
  payment?: string;
  cost?: () => Promise<string | undefined>;
  /** The failure is DeviceRouter's own answer, so it already carries its reason and hint. */
  answered?: (error: unknown) => error is AppError;
};

async function ownBuilder(flags: CliFlags, env: NodeJS.ProcessEnv, secrets: Secrets) {
  const { builder, maxBuildMinutes: maxMinutes, buildKeyEnv, maxUsd } = flags;
  if (!builder || !maxMinutes || maxUsd !== undefined)
    throw new AppError(
      'INVALID_ARGS',
      maxUsd === undefined
        ? 'Specify --builder, --platform ios, --max-build-minutes and --send-source.'
        : 'Your own build account cannot enforce --max-usd. Use --max-build-minutes.',
      JOB.options,
    );
  const key = accountKey(env, buildKeyEnv);
  secrets.add(key);
  const { run } = await resolveBuilder(builder, env, secrets);
  return {
    maxMinutes,
    run: (request, context) => run(request, { ...context, env: { AGENT_DEVICE_BUILD_KEY: key } }),
  } satisfies SelectedBuilder;
}

export function usesDeviceRouter({ builder, buildKeyEnv, maxBuildMinutes }: CliFlags) {
  return !builder && !buildKeyEnv && maxBuildMinutes === undefined;
}

export async function requestQuote(host: HostEnvironment, flags: CliFlags, secrets: Secrets) {
  const maxUsdMicros = flags.maxUsd === undefined ? undefined : parseMaxUsdMicros(flags.maxUsd);
  const stateDir = resolveDaemonPaths(flags.stateDir, host).baseDir;
  const api = buildApi(() => resolveHostedCloudAccess({ env: host.env, stateDir }), secrets.add);
  const quote = await quoteBuild(api);
  return { api, quote, maxUsdMicros, payment: renderQuote(quote, maxUsdMicros) };
}

async function deviceRouterBuilder(
  { host, flags, named }: ApprovedBuild,
  secrets: Secrets,
): Promise<SelectedBuilder> {
  const { api, quote, maxUsdMicros, payment } = await requestQuote(host, flags, secrets);
  named?.(quote.builder);
  await ensureDeviceRouterPlugins(host.env, writeStderr);
  const { prepareOnMachine } = await resolveBuilder(quote.builder, host.env, secrets);
  if (!prepareOnMachine)
    throw new AppError(
      'COMMAND_FAILED',
      `The installed ${quote.builder} plugin is too old for DeviceRouter builds.`,
      {
        ...JOB.provider,
        hint: 'Run agent-device plugins list, then agent-device plugins update <package>.',
      },
    );
  let machine: ReturnType<typeof buildMachine> | undefined;
  let pluginError: unknown;
  const failed = (error: unknown): never => {
    pluginError = error;
    throw error;
  };
  return {
    maxMinutes: quote.maxMinutes,
    payment,
    cost: async () => await machine?.cost(),
    answered: (error): error is AppError => error instanceof AppError && error !== pluginError,
    async run({ maxMinutes: _, ...request }, context) {
      const build = await prepareOnMachine(request).catch((error: unknown) =>
        failed(discloseDispatch(asAppError(error), 'no')),
      );
      const { stage, log } = context;
      stage?.('preparing');
      machine = buildMachine({ api, quote, maxUsdMicros, context });
      return await machine.use((access, signal) =>
        // After an abort, the machine's owner names the cause.
        build(access, { signal, stage, log }).catch((error: unknown) => {
          if (signal.aborted) throw error;
          return failed(error);
        }),
      );
    },
  };
}

export type ApprovedBuild = {
  cloudSelectors?: DeviceSelector;
  flags: CliFlags;
  host: HostEnvironment;
  preview: Preview;
  sourceDir: string;
  signal: AbortSignal;
  client: AgentDeviceClient;
  approval: string;
  cleanup: BuildCleanup;
  timings: BuildTimings;
  /** Receives the builder that DeviceRouter chose. */
  named?: (builder: string) => void;
};

export async function approvedBuild(options: ApprovedBuild) {
  const { flags, host, preview, sourceDir, signal, approval, cleanup, timings } = options;
  const { platform } = flags;
  if (platform !== 'ios')
    throw new AppError('INVALID_ARGS', 'Specify --platform ios.', JOB.options);
  const secrets = buildSecrets();
  const selected: SelectedBuilder = usesDeviceRouter(flags)
    ? await deviceRouterBuilder(options, secrets)
    : await ownBuilder(flags, host.env, secrets);
  const { maxMinutes, payment, cost, answered } = selected;
  const plan = await prepareVerification(options);
  const buildId = randomUUID();
  const { callbacks, current } = jobProgress(secrets);
  if (signal.aborted)
    throw new AppError('COMMAND_FAILED', 'Build canceled.', VERIFICATION.canceled);
  const next =
    plan.kind === 'install'
      ? 'Will install on the selected simulator.'
      : `${plan.reason} Will save the app without installing it.`;
  callbacks.log(`${approval} ${next}`);
  if (payment) callbacks.log(payment);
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
    env: {},
    signal,
  };
  const run = () =>
    waitForBuild(signal, cleanup, async () => {
      signal.addEventListener('abort', timings.endBuilder, { once: true });
      try {
        return await selected.run(request, context);
      } finally {
        signal.removeEventListener('abort', timings.endBuilder);
        timings.endBuilder();
      }
    });
  const output = await run().catch((error: unknown) => {
    if (!signal.aborted && answered?.(error)) {
      const started = current().state !== 'unknown';
      if (started || error.details?.dispatched === 'no') {
        const job = started ? current() : { state: 'not-started' };
        error.details = { ...error.details, buildId, job };
        throw error;
      }
    }
    const failure = pluginFailure(error, secrets);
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
  const facts = { buildId, job, warning, ...(payment && { payment }) };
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
      cost,
    };
  }
  return { ...facts, ...(await plan.verify(artifactPath, cleanup, facts)), cost };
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
