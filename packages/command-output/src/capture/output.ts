import type { CommandName } from '@agent-device/command-surface';
import type { AuditSnapshotCommandResult } from '@agent-device/contracts/capture';
import type { CaptureSnapshotResult } from '@agent-device/contracts/client';
import { dedupeInheritedSnapshotLabels } from '@agent-device/capture-kit/snapshot-label-dedup';
import { auditCliOutput } from './audit-output.ts';
import { formatSnapshotText } from '../output/snapshot.ts';
import { messageOutput, type CliOutputFormatter, type CliOutput } from '../output-common.ts';

export async function snapshotCliOutput(params: {
  result: CaptureSnapshotResult;
  raw?: boolean;
  interactiveOnly?: boolean;
  scope?: string;
  depth?: number;
}): Promise<CliOutput> {
  const { serializeSnapshotResult } = await import('../output/result-serialization.ts');
  // --raw is the full-fidelity escape hatch (e.g. rect fallback lookups): keep
  // it byte-for-byte, undeduped. Every other presentation (default text and
  // --json) collapses labels/identifiers that repeat an ancestor's value.
  // A non-default responseLevel (e.g. digest) can hand back a payload with no
  // `nodes` array at all; leave it untouched rather than assume the shape.
  const presentedResult =
    params.raw || !Array.isArray(params.result.nodes)
      ? params.result
      : { ...params.result, nodes: dedupeInheritedSnapshotLabels(params.result.nodes) };
  const data = serializeSnapshotResult(presentedResult);
  return {
    data,
    // Programmatic SDK callers can see `unchanged` and the keyboard route facts; CLI `snapshot --json`
    // hides them for schema compatibility.
    jsonData: withoutTextPresentationFields(data),
    stderr: params.result.snapshotDiagnostics?.warning
      ? `${params.result.snapshotDiagnostics.warning}\n`
      : undefined,
    text: formatSnapshotText(data, {
      raw: params.raw,
      flatten: params.interactiveOnly,
      scoped: typeof params.scope === 'string' && params.scope.trim().length > 0,
      depthLimited: typeof params.depth === 'number',
    }),
  };
}

export const captureCliOutputFormatters = {
  snapshot: async ({ input, result }) =>
    await snapshotCliOutput({
      result: result as Parameters<typeof snapshotCliOutput>[0]['result'],
      raw: input.raw as boolean | undefined,
      interactiveOnly: input.interactiveOnly as boolean | undefined,
      scope: input.scope as string | undefined,
      depth: input.depth as number | undefined,
    }),
  audit: async ({ result }) => auditCliOutput(result as AuditSnapshotCommandResult),
  wait: messageOutput,
  alert: messageOutput,
  // Android permission revokes append a relaunch warning (#1796); render it for humans too.
  settings: messageOutput,
} as const satisfies Partial<Record<CommandName, CliOutputFormatter>>;

function withoutTextPresentationFields(data: Record<string, unknown>): Record<string, unknown> {
  const {
    unchanged: _unchanged,
    keyboardEnterServed: _keyboardEnterServed,
    keyboardDismissServed: _keyboardDismissServed,
    ...outputData
  } = data;
  return outputData;
}
