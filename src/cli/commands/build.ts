import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { keepLeaseDuring } from '@agent-device/daemon-client';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { asAppError } from '@agent-device/kernel/errors';
import { writeStderr } from '../process-exit.ts';
import { startBuildTimings } from './build-timings.ts';
import { approvedBuild, checkBuildPlatform } from './build-run.ts';
import { type Preview, withBuildSource } from './build-source.ts';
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

export function sendBuild(host: HostEnvironment, flags: CliFlags, client: AgentDeviceClient) {
  return withBuildSignal(async (signal) => {
    const extra = flags.sendFile ?? [];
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
    const clock = startBuildTimings();
    const result = await keepLeaseDuring(signal, renew, () =>
      withBuildSource(
        host,
        extra,
        signal,
        (preview, sourceDir, cleanup) =>
          approvedBuild({
            flags,
            env: host.env,
            preview,
            sourceDir,
            signal,
            client,
            approval: `Approved ${summary(preview, flags.builder).total}. ${warning}`,
            cleanup,
            timings: clock,
          }).finally(clock.end),
        clock.end,
      ),
    ).catch((error: unknown) => {
      const failure = asAppError(error);
      failure.details = { ...failure.details, timings: clock.entries() };
      throw failure;
    });
    const data = { ...result, timings: clock.entries() };
    if (!flags.json) writeStderr(clock.summary() + '\n');
    await writeCommandOutput(flags, data, () => {
      if (data.stage === 'built')
        return `Build ${data.buildId} finished. ${data.message} Saved ${data.artifactPath}\nAfter connecting, run this command. Add --session <name> for a named connection.\n${data.installCommand}`;
      return data.stage === 'opened'
        ? `Build ${data.buildId}. ${data.message}`
        : `Build ${data.buildId} confirmed ${data.bundleId} in ${data.session}.`;
    });
  });
}

export async function previewBuild(host: HostEnvironment, flags: CliFlags) {
  checkBuildPlatform(flags);
  return withBuildSignal(async (signal) => {
    const extra = flags.sendFile ?? [];
    const preview = await withBuildSource(host, extra, signal, async (data) => data);
    const { bytes, total } = summary(preview, flags.builder);
    const groups: Partial<Record<(typeof preview.omitted)[number]['reason'], string[]>> = {};
    for (const f of preview.omitted) (groups[f.reason] ??= []).push(f.path);
    const npm = groups.secret?.find((f) => path.basename(f).toLowerCase() === '.npmrc');
    await writeCommandOutput(flags, { ...preview, bytes, builder: flags.builder, warning }, () =>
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
        warning,
        `Would send ${total}. Use --json for the full list. Nothing sent or billed.`,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  });
}
