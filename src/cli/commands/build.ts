import { randomUUID } from 'node:crypto';
import { readVersion } from '@agent-device/host-kit/version';
import path from 'node:path';
import { keepLeaseDuring } from '@agent-device/daemon-client';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { asAppError, isRequestCanceledDetails, AppError } from '@agent-device/kernel/errors';
import { writeStderr } from '../process-exit.ts';
import { startBuildTimings } from './build-timings.ts';
import { buildVariables, describeVariables, type BuildVariables } from './build-env.ts';
import {
  approvedBuild,
  buildCap,
  buildSecrets,
  checkBuildPlatform,
  checkXcodeVersion,
  requestQuote,
  usesDeviceRouter,
} from './build-run.ts';
import { BUILD_REASONS, type Preview, withBuildSource } from './build-source.ts';
import { JOB, VERIFICATION } from './build-reasons.ts';
import { pluginConnectionInventory } from '@agent-device/plugins/connection';
import { buildReceipt, type CloudBuildReceipt } from '../connection/build-receipt.ts';
import { overBudget, quotedCap, renderQuote } from '../connection/cloud-build.ts';
import { writeCommandOutput } from './shared.ts';

function size(bytes: number) {
  return `${bytes} byte${bytes === 1 ? '' : 's'}`;
}

const warning = 'The secret check looks at file names only.';

function summary({ files }: Preview, builder?: string) {
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const total = `${files.length} file${files.length === 1 ? '' : 's'}, ${size(bytes)}`;
  return { bytes, total: builder ? `${total} to ${builder}` : total };
}

async function withBuildSignal(work: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await work(controller.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

type RecordReceipt = (receipt: CloudBuildReceipt) => void;

export type PrepareBuildReceipt = () => Promise<RecordReceipt | undefined>;

function reportBuild(
  record: RecordReceipt,
  host: HostEnvironment,
  flags: CliFlags,
  clock: ReturnType<typeof startBuildTimings> | undefined,
  failure?: AppError,
) {
  const { builder, configuration, platform } = flags;
  if (platform !== 'ios' && platform !== 'android') return;
  const reason = failure?.details?.reason;
  const cancelled =
    reason === VERIFICATION.canceled.reason || isRequestCanceledDetails(failure?.details);
  const known = [
    ...Object.values(BUILD_REASONS),
    ...Object.values(JOB),
    ...Object.values(VERIFICATION),
  ].find((row) => row.reason === reason);
  const plugin = pluginConnectionInventory(host.env).find(
    (entry) => entry.provider === builder && entry.state === 'active',
  );
  record(
    buildReceipt({
      builder,
      builderVersion: plugin?.version,
      platform,
      configuration,
      cliVersion: readVersion(),
      outcome: !failure ? 'succeeded' : cancelled ? 'cancelled' : 'failed',
      reason: known?.reason,
      failedStage: clock?.lastStage(),
      elapsedMs: clock?.elapsedMs() ?? 0,
      timings: clock?.entries() ?? [],
    }),
  );
}

/** `heldTokens` are credentials of the command that `flags` no longer shows, such as a session's. */
export function sendBuild(
  host: HostEnvironment,
  flags: CliFlags,
  client: AgentDeviceClient,
  heldTokens: (string | undefined)[],
  prepareReceipt?: PrepareBuildReceipt,
  cloudFlagsBeforeRestore?: CliFlags,
) {
  const cloudSelectors = cloudFlagsBeforeRestore && {
    udid: cloudFlagsBeforeRestore.udid,
    deviceName: cloudFlagsBeforeRestore.udid ? undefined : cloudFlagsBeforeRestore.device,
    serial: cloudFlagsBeforeRestore.serial,
    target: cloudFlagsBeforeRestore.target,
  };
  return withBuildSignal(async (signal) => {
    const variables = buildVariables(flags, host.env, heldTokens);
    const extra = flags.sendFile ?? [];
    const observed = { ...flags };
    const { leaseId } = flags;
    const renew = leaseId
      ? (signal: AbortSignal) =>
          client.leases.heartbeat({
            leaseId,
            session: flags.session,
            requestId: randomUUID(),
            signal,
          })
      : undefined;
    const {
      result: { cost, ...result },
      clock,
    } = await keepLeaseDuring(signal, renew, async () => {
      const receipt = await prepareReceipt?.();
      if (signal.aborted) {
        const failure = new AppError('COMMAND_FAILED', 'Build canceled before staging.', {
          ...VERIFICATION.canceled,
          job: { state: 'not-started' },
          timings: [],
        });
        if (receipt) reportBuild(receipt, host, observed, undefined, failure);
        throw failure;
      }
      const clock = startBuildTimings();
      const result = await withBuildSource(
        host,
        extra,
        signal,
        (preview, sourceDir, cleanup) => {
          clock.staged();
          return approvedBuild({
            cloudSelectors,
            flags,
            host,
            preview,
            sourceDir,
            signal,
            client,
            approval: `Approved ${summary(preview, flags.builder).total}. ${warning}${describeVariables(variables)}`,
            variables,
            cleanup,
            timings: clock,
            named: (builder) => {
              observed.builder = builder;
            },
          }).finally(clock.end);
        },
        clock.end,
      ).catch((error: unknown) => {
        const failure = asAppError(error);
        failure.details = { ...failure.details, timings: clock.entries() };
        if (receipt) reportBuild(receipt, host, observed, clock, failure);
        throw failure;
      });
      if (receipt && result.stage !== 'built') reportBuild(receipt, host, observed, clock);
      return { result, clock };
    });
    const data = { ...result, timings: clock.entries() };
    if (!flags.json) writeStderr(clock.summary() + '\n');
    await writeCommandOutput(flags, data, () => {
      const build = `Build ${data.buildId}${data.xcodeVersion ? ` with Xcode ${data.xcodeVersion}` : ''}`;
      if (data.stage === 'built')
        return `${build} finished. ${data.message} Saved ${data.artifactPath}\nAfter connecting, run this command. Add --session <name> for a named connection.\n${data.installCommand}`;
      return data.stage === 'opened'
        ? `${build}. ${data.message}`
        : `${build} confirmed ${data.bundleId} in ${data.session}.`;
    });
    const paid = await cost?.();
    if (paid) writeStderr(paid + '\n');
  });
}

/** A preview still lists the files when no price is available, for example without a login. */
async function previewQuote(host: HostEnvironment, flags: CliFlags, variables: BuildVariables) {
  buildCap(flags);
  try {
    const { quote, fits } = await requestQuote(host, flags, buildSecrets(variables));
    const env = Object.keys(variables).map((name) => ` --env ${name}`);
    const { funding, maxUsdMicros, maxMinutes } = quote;
    const xcode = flags.xcodeVersion ? ` --xcode ${shellQuoteIfNeeded(flags.xcodeVersion)}` : '';
    const next = fits
      ? `To build, run the command again with --platform ios --send-source --max-usd ${quotedCap(quote)}${env.join('')}${xcode}`
      : overBudget(quote).message;
    return { quote: { payment: renderQuote(quote), funding, maxUsdMicros, maxMinutes, next } };
  } catch (error) {
    const { code, message, details } = asAppError(error);
    return { quoteError: { code, message, reason: details?.reason, hint: details?.hint } };
  }
}

export async function previewBuild(host: HostEnvironment, flags: CliFlags) {
  checkBuildPlatform(flags);
  checkXcodeVersion(flags);
  return withBuildSignal(async (signal) => {
    const variables = buildVariables(flags, host.env);
    const variablesNote = describeVariables(variables).trim();
    const named = variablesNote && { variables: Object.keys(variables), variablesNote };
    const extra = flags.sendFile ?? [];
    const preview = await withBuildSource(host, extra, signal, async (data) => data);
    const { bytes, total } = summary(preview, flags.builder);
    const quoted = usesDeviceRouter(flags) ? await previewQuote(host, flags, variables) : undefined;
    const groups: Partial<Record<(typeof preview.omitted)[number]['reason'], string[]>> = {};
    for (const f of preview.omitted) (groups[f.reason] ??= []).push(f.path);
    const npm = groups.secret?.find((f) => path.basename(f).toLowerCase() === '.npmrc');
    const { builder, xcodeVersion } = flags;
    const data = { ...preview, bytes, builder, xcodeVersion, warning, ...named, ...quoted };
    await writeCommandOutput(flags, data, () =>
      [
        ...preview.files
          .filter((f) => f.edited || extra.includes(f.path))
          .map((f) => `${JSON.stringify(f.path)} (${size(f.bytes)})${f.edited ? ' [edited]' : ''}`),
        ...Object.entries(groups).flatMap(([reason, files]) => [
          `Omitted ${files.length} (${reason})`,
          ...files.slice(0, reason === 'missing' ? 0 : 20).map((f) => JSON.stringify(f)),
        ]),
        npm &&
          `${JSON.stringify(npm)} may hold a registry token. If it only has settings such as node-linker, add --send-file ${shellQuoteIfNeeded(npm)}.`,
        groups.secret &&
          'Review sensitive files first. Use --send-file <path> for each one you need.',
        groups['hidden-edits'] &&
          'Git filters, ident, --skip-worktree and --assume-unchanged can hide local edits. Use --send-file <path> to include a reviewed file.',
        preview.untracked.length > 0 &&
          `Untracked files omitted: ${preview.untracked.length}. Use --send-file <path> to include one.`,
        variablesNote,
        xcodeVersion && `Xcode version: ${xcodeVersion}`,
        warning,
        `Would send ${total}. Use --json for the full list. ${quoted ? 'No source was sent. Nothing was billed.' : 'Nothing sent or billed.'}`,
        quoted?.quote && `${quoted.quote.payment}\n${quoted.quote.next}`,
        quoted?.quoteError && [quoted.quoteError.message, quoted.quoteError.hint].join(' ').trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  });
}
