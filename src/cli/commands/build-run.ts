import { randomUUID } from 'node:crypto';
import type { DeviceSelector } from '@agent-device/kernel/device';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  pluginInstallCommand,
  vettedPluginVersion,
} from '@agent-device/contracts/plugin-installation';
import { readVersion } from '@agent-device/host-kit/version';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { getProviderPluginDeclaration } from '@agent-device/contracts/provider-plugin-catalog';
import { registerDiagnosticSensitiveValue } from '@agent-device/host-kit/diagnostics';
import { loadProviderPlugin, preparePluginProvider } from '../connection/provider-policy.ts';
import { resolveHostedCloudAccess } from '../connection/cloud-access.ts';
import {
  buildApi,
  buildMachine,
  BuildMachineError,
  overBudget,
  quoteBuild,
  renderQuote,
} from '../connection/cloud-build.ts';
import { parseMaxUsdMicros } from '../connection/cloud-session-api.ts';
import { ensureDeviceRouterPlugins } from '../connection/device-router-plugins.ts';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { AppError, asAppError, discloseDispatch, errorMessage } from '@agent-device/kernel/errors';
import { hideLiterals, linesToHide } from '@agent-device/kernel/redaction';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { isVariableName, refuseCredentials, type BuildVariables } from './build-env.ts';
import { JOB, VERIFICATION } from './build-reasons.ts';
import { installCommand, keepDownload, prepareVerification } from './build-verify.ts';
import type { BuildContext, BuildSupport, MachineBuild } from '@agent-device/plugins/contract';
import { writeStderr } from '../process-exit.ts';
import type { BuildTimings } from './build-timings.ts';
import type { BuildCleanup, Preview } from './build-source.ts';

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

export function buildSecrets(variables: BuildVariables = {}) {
  const lines = linesToHide(Object.values(variables));
  lines.forEach(registerDiagnosticSensitiveValue);
  const values = new Set(lines);
  return {
    /** Takes a credential that the command resolved, and refuses a variable that contains it. */
    add(value: string) {
      registerDiagnosticSensitiveValue(value);
      values.add(value);
      refuseCredentials(variables, [value]);
    },
    redact: (text: string) =>
      lines.length
        ? hideLiterals(text, values)
        : [...values].reduce((clean, value) => clean.replaceAll(value, '[redacted]'), text),
  };
}
type Secrets = ReturnType<typeof buildSecrets>;

function pluginFailure(error: unknown, { redact }: Secrets) {
  const clean = (text: string) => redact(text).slice(0, 4096);
  const message = clean(errorMessage(error));
  const details = error instanceof AppError ? error.details : undefined;
  // A secret can sit in any field of the original error or of its causes, so only text is kept.
  const text = (value: unknown) => (typeof value === 'string' ? clean(value) : undefined);
  return { message, pluginReason: text(details?.reason), hint: text(details?.hint) };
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
    buildKeyEnv && isVariableName(buildKeyEnv) && Object.hasOwn(env, buildKeyEnv)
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

export function checkXcodeVersion({ xcodeVersion }: CliFlags) {
  if (xcodeVersion?.trim() === '')
    throw new AppError('INVALID_ARGS', '--xcode needs a version, such as 27.1.', JOB.options);
}

const buildCanceled = () =>
  new AppError('COMMAND_FAILED', 'Build canceled.', VERIFICATION.canceled);

async function resolveBuilder(
  builder: string,
  env: NodeJS.ProcessEnv,
  secrets: Secrets,
  signal: AbortSignal,
  canceled: () => AppError,
) {
  // `build` skips the startup sync so that a preview never runs npm.
  await preparePluginProvider(builder, env, signal);
  if (signal.aborted) throw canceled();
  // A saved connection can have loaded the store before the sync.
  (await import('@agent-device/plugins/connection')).forgetPrimedPluginConnections(env);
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
    const { message, pluginReason } = pluginFailure(lookup.error, secrets);
    const text = `Could not load builder ${builder}. ${message}`;
    const hint = policy?.details?.hint ?? list;
    throw new AppError('COMMAND_FAILED', text, { ...JOB.load, pluginReason, hint });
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
};

function unsupported(option: string) {
  return new AppError('INVALID_ARGS', `The builder plugin does not support ${option}.`, {
    ...JOB.provider,
    hint: `Run agent-device plugins list and update the plugin, or remove ${option}.`,
  });
}

function checkSupport(support: BuildSupport, variables: BuildVariables = {}, xcode?: string) {
  if (support.variables !== true && Object.keys(variables).length) throw unsupported('--env');
  if (support.xcode !== true && xcode) throw unsupported('--xcode');
}

async function ownBuilder(
  { host, flags, signal, variables }: ApprovedBuild,
  secrets: Secrets,
): Promise<SelectedBuilder> {
  const { builder, maxBuildMinutes: maxMinutes, buildKeyEnv, maxUsd } = flags;
  if (!builder || !maxMinutes || maxUsd !== undefined)
    throw new AppError(
      'INVALID_ARGS',
      maxUsd === undefined
        ? 'Specify --builder, --platform ios, --max-build-minutes and --send-source.'
        : 'Your own build account cannot enforce --max-usd. Use --max-build-minutes.',
      JOB.options,
    );
  const key = accountKey(host.env, buildKeyEnv);
  secrets.add(key);
  const support = await resolveBuilder(builder, host.env, secrets, signal, buildCanceled);
  checkSupport(support, variables, flags.xcodeVersion);
  const account = { AGENT_DEVICE_BUILD_KEY: key };
  return {
    maxMinutes,
    run: (request, context) => support.run(request, { ...context, env: account }),
  };
}

export function usesDeviceRouter({ builder, buildKeyEnv, maxBuildMinutes }: CliFlags) {
  return !builder && !buildKeyEnv && maxBuildMinutes === undefined;
}

export function buildCap({ maxUsd }: CliFlags) {
  return maxUsd === undefined ? undefined : parseMaxUsdMicros(maxUsd, { zero: true });
}

export async function requestQuote(host: HostEnvironment, flags: CliFlags, secrets: Secrets) {
  const maxUsdMicros = buildCap(flags);
  const stateDir = resolveDaemonPaths(flags.stateDir, host).baseDir;
  const api = buildApi(() => resolveHostedCloudAccess({ env: host.env, stateDir }), secrets.add);
  const quote = await quoteBuild(api);
  const fits = maxUsdMicros === undefined || BigInt(maxUsdMicros) >= BigInt(quote.maxUsdMicros);
  return { api, quote, maxUsdMicros, fits };
}

async function deviceRouterBuilder(
  { host, flags, named, signal, variables }: ApprovedBuild,
  secrets: Secrets,
): Promise<SelectedBuilder> {
  const { api, quote, maxUsdMicros, fits } = await requestQuote(host, flags, secrets);
  if (!fits) throw overBudget(quote);
  named?.(quote.builder);
  await ensureDeviceRouterPlugins(host.env, writeStderr);
  const support = await resolveBuilder(quote.builder, host.env, secrets, signal, () =>
    canceledMachine({ state: 'unknown' }, randomUUID(), true),
  );
  const prepareOnMachine = support.prepareOnMachine?.bind(support);
  if (!prepareOnMachine) {
    // A bare `add` replaces a pinned version, which `update` keeps. A source build has no release.
    const declaration = getProviderPluginDeclaration(quote.builder);
    const version = readVersion();
    const hint = declaration
      ? `Run ${vettedPluginVersion(declaration.package, version) ? `agent-device plugins add ${declaration.package}` : pluginInstallCommand(declaration, version)} and retry.`
      : 'Run agent-device plugins list and update the builder plugin.';
    throw new AppError(
      'COMMAND_FAILED',
      `The installed ${quote.builder} plugin is too old for DeviceRouter builds.`,
      { ...JOB.provider, hint },
    );
  }
  checkSupport(support, variables, flags.xcodeVersion);
  let machine: ReturnType<typeof buildMachine> | undefined;
  return {
    maxMinutes: quote.maxMinutes,
    payment: renderQuote(quote),
    cost: async () => await machine?.cost(),
    async run({ maxMinutes: _, ...request }, context) {
      const { stage, log, variables } = context;
      let build: MachineBuild;
      try {
        build = await prepareOnMachine(request);
      } catch (error) {
        throw discloseDispatch(asAppError(error), 'no');
      }
      stage?.('preparing');
      machine = buildMachine(api, quote, context, maxUsdMicros);
      return await machine.use(async (access, signal) =>
        build(access, { signal, stage, log, variables }),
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
  variables?: BuildVariables;
  /** Receives the builder that DeviceRouter chose. */
  named?: (builder: string) => void;
};

export async function approvedBuild(options: ApprovedBuild) {
  const { flags, preview, sourceDir, signal, approval, cleanup, timings, variables } = options;
  const { platform } = flags;
  if (platform !== 'ios')
    throw new AppError('INVALID_ARGS', 'Specify --platform ios.', JOB.options);
  checkXcodeVersion(flags);
  const secrets = buildSecrets(variables);
  const selected: SelectedBuilder = usesDeviceRouter(flags)
    ? await deviceRouterBuilder(options, secrets)
    : await ownBuilder(options, secrets);
  const { maxMinutes, payment, cost } = selected;
  const buildId = randomUUID();
  const { callbacks, current } = jobProgress(secrets);
  if (signal.aborted && payment) throw canceledMachine(current(), buildId, true);
  const plan = await prepareVerification(options);
  if (signal.aborted) throw buildCanceled();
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
    ...(flags.xcodeVersion && { xcodeVersion: flags.xcodeVersion }),
    outDir: cleanup.outDir,
  } as const;
  const context = {
    ...callbacks,
    stage: timings.pluginStage,
    env: {},
    variables,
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
    const refused =
      current().state === 'unknown' &&
      error instanceof AppError &&
      error.details?.dispatched === 'no';
    if (signal.aborted && payment) throw canceledMachine(current(), buildId, refused);
    if (error instanceof BuildMachineError) {
      const job = refused ? { state: 'not-started' } : current();
      const open = current().state === 'running' ? ` ${jobStatus(current(), maxMinutes)}` : '';
      error.message += open;
      error.details = { ...error.details, buildId, job };
      throw error;
    }
    const failure = pluginFailure(error, secrets);
    if (refused)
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
      );
    throw jobFailure(current(), buildId, maxMinutes, signal.aborted, preview, failure);
  });
  const job = current();
  const warning =
    job.state === 'ended' ? undefined : `Build ${buildId}. ${jobStatus(job, maxMinutes)}`;
  if (warning) callbacks.log(warning);
  const facts = {
    buildId,
    job,
    warning,
    ...(payment && { payment }),
    ...(flags.xcodeVersion && { xcodeVersion: output.xcodeVersion }),
  };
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

/** `machine` marks a cancel that the person asked for, so the CLI prints only this message. */
function canceledMachine(job: Job, buildId: string, refused: boolean) {
  const [machine, status] =
    job.state === 'ended'
      ? ['stopped', 'Machine stopped.']
      : refused
        ? ['not-started', 'No machine was started.']
        : ['unconfirmed', 'The machine may still run. DeviceRouter stops it within a few minutes.'];
  return new AppError('COMMAND_FAILED', `Build canceled. ${status}`, {
    ...(machine === 'unconfirmed' ? JOB.uncertain : VERIFICATION.canceled),
    hint: 'Run the command again to build.',
    machine,
    buildId,
    job: refused ? { state: machine } : job,
  });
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
  const files = omitted.length ? '\nOmitted tracked files: ' + JSON.stringify(omitted) : '';
  return new AppError(
    'COMMAND_FAILED',
    `${status} ${jobStatus(job, maxMinutes)} ${failure.message}${files}`,
    {
      ...reason,
      buildId,
      job,
      omitted,
      pluginReason: failure.pluginReason,
      hint: canceled ? undefined : failure.hint,
    },
  );
}
