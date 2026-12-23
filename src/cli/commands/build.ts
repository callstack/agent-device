import path from 'node:path';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { CliFlags } from '@agent-device/contracts/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { withBuildSource } from './build-source.ts';
import { writeCommandOutput } from './shared.ts';

function size(bytes: number) {
  return `${bytes} byte${bytes === 1 ? '' : 's'}`;
}

export async function previewBuild(host: HostEnvironment, flags: CliFlags) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await withBuildSource(host, flags.sendFile ?? [], controller.signal, async (preview) => {
      const bytes = preview.files.reduce((sum, file) => sum + file.bytes, 0);
      const secrets = preview.omitted.filter((f) => f.reason === 'secret');
      const npm = secrets.filter((f) => path.basename(f.path).toLowerCase() === '.npmrc');
      await writeCommandOutput(flags, { ...preview, bytes }, () =>
        [
          ...preview.files
            .filter((f) => f.edited || flags.sendFile?.includes(f.path))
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
          `${preview.files.length} file${preview.files.length === 1 ? '' : 's'}, ${size(bytes)}. Use --json for the full list. Nothing sent or billed.`,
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
