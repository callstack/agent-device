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
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const extra = flags.sendFile ?? [];
    const warning = 'The secret check looks at file names only.';
    const destination = flags.builder ? ` to ${flags.builder}` : '';
    const data = await withBuildSource(host, extra, signal, async (preview, dir, cleanup) => {
      const bytes = preview.files.reduce((sum, file) => sum + file.bytes, 0);
      const total = `${preview.files.length} file${preview.files.length === 1 ? '' : 's'}, ${size(bytes)}${destination}`;
      if (!flags.sendSource) return { preview, bytes, total };
      const message = `Approved ${total}. ${warning}`;
      return approvedBuild(flags, host.env, preview, dir, signal, client, message, cleanup);
    });
    if ('buildId' in data)
      return writeCommandOutput(
        flags,
        data,
        () => `Build ${data.buildId} confirmed ${data.bundleId} in ${data.session}.`,
      );
    const { preview, bytes, total } = data;
    const groups: Record<string, string[]> = {};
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
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
