import path from 'node:path';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { approvedBuild, checkBuildPlatform } from './build-run.ts';
import { withBuildSource } from './build-source.ts';
import { writeCommandOutput } from './shared.ts';

function size(bytes: number) {
  return `${bytes} byte${bytes === 1 ? '' : 's'}`;
}

export async function runBuild(
  host: HostEnvironment,
  flags: CliFlags,
  client: AgentDeviceClient | null,
) {
  checkBuildPlatform(flags);
  const controller = new AbortController();
  const { signal } = controller;
  const extra = flags.sendFile ?? [];
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await withBuildSource(host, extra, signal, async (preview, sourceDir, cleanup) => {
      const bytes = preview.files.reduce((sum, file) => sum + file.bytes, 0);
      const warning = 'The secret check looks at file names only.';
      const destination = flags.builder ? ` to ${flags.builder}` : '';
      const total = `${preview.files.length} file${preview.files.length === 1 ? '' : 's'}, ${size(bytes)}`;
      if (flags.sendSource) {
        const result = await approvedBuild(
          flags,
          host.env,
          preview,
          sourceDir,
          signal,
          client,
          `Approved ${total}${destination}. ${warning}`,
          cleanup,
        );
        return writeCommandOutput(
          flags,
          result,
          () => `Build ${result.buildId} confirmed ${result.bundleId} in ${result.session}.`,
        );
      }
      const secrets = preview.omitted.filter((f) => f.reason === 'secret');
      const npm = secrets.filter((f) => path.basename(f.path).toLowerCase() === '.npmrc');
      await writeCommandOutput(flags, { ...preview, bytes, builder: flags.builder, warning }, () =>
        [
          ...preview.files
            .filter((f) => f.edited || extra.includes(f.path))
            .map(
              (f) => `${JSON.stringify(f.path)} (${size(f.bytes)})${f.edited ? ' [edited]' : ''}`,
            ),
          ...preview.omitted.map((f) => `Omitted ${JSON.stringify(f.path)} (${f.reason})`),
          ...npm.map(
            (f) =>
              `${JSON.stringify(f.path)} may hold a registry token. If it only has settings such as node-linker, add --send-file ${shellQuoteIfNeeded(f.path)}.`,
          ),
          secrets.length > npm.length &&
            'Review sensitive files first. Use --send-file <path> for each one you need.',
          preview.omitted.some((f) => f.reason === 'hidden-edits') &&
            'Git filters, --skip-worktree and --assume-unchanged can hide local edits. Use --send-file <path> to include a reviewed file.',
          preview.untracked.length > 0 &&
            `Untracked files omitted: ${preview.untracked.length}. Use --send-file <path> to include one.`,
          warning,
          `Would send ${total}${destination}. Use --json for the full list. Nothing sent or billed.`,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    });
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
