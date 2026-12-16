import type { VoiceOverResult } from '@agent-device/contracts/voiceover';
import type { CommandName } from '@agent-device/command-surface';
import type { CommandRequestResult } from '@agent-device/contracts/client';
import { snapshotNodeKind, type SnapshotNode } from '@agent-device/kernel/snapshot';
import { displayLabel } from '@agent-device/capture-kit/snapshot-lines';
import { readCommandMessage } from '@agent-device/kernel/success-text';
import {
  messageCliOutput,
  messageOutput,
  pinnedRefText,
  resultOutput,
  type CliOutputFormatter,
  type CliOutput,
} from '../output-common.ts';
import { withSettleCapableNotes } from '../settle-output.ts';

function voiceOverCliOutput(result: VoiceOverResult): CliOutput {
  const lines = [`VoiceOver: ${result.enabled ? 'on' : 'off'}`];
  if (result.speech !== undefined) lines.push(`Speech: ${result.speech}`);
  return { data: result, text: lines.join('\n') };
}

// `get`'s format is a required two-value field on every surface, so this is total over it rather
// than a third branch no caller can reach. Its stdout is the read value, which is why the command
// declares `parseableOutput` and its warnings land on stderr (#2682).
function getCliOutput(params: {
  result: CommandRequestResult;
  format: 'text' | 'attrs';
}): CliOutput {
  const data = params.result as Record<string, unknown>;
  if (params.format === 'attrs') {
    return { data, text: JSON.stringify(data.node ?? {}, null, 2) };
  }
  return { data, text: typeof data.text === 'string' ? data.text : '' };
}

function findCliOutput(result: CommandRequestResult): CliOutput {
  const data = result as Record<string, unknown>;
  // Interactive find actions (click/fill/focus/type) carry the same success message as
  // their direct counterparts; prefer it over the raw text field fill responses include.
  const message = readCommandMessage(data);
  if (message) return { data, text: message };
  if (typeof data.text === 'string') return { data, text: data.text };
  if (Array.isArray(data.matches)) {
    return { data, text: formatFindMatchLines(data.matches, data.refsGeneration) };
  }
  // A read-only find that returns a reusable ref renders it pinned (ADR 0014).
  const pinned = pinnedRefText(data.ref, data.refsGeneration);
  if (pinned) return { data, text: `Found: ${pinned}` };
  if (typeof data.found === 'boolean') return { data, text: `Found: ${data.found}` };
  if (data.node) return { data, text: JSON.stringify(data.node, null, 2) };
  return messageCliOutput(data);
}

type FindMatchView = { ref?: string; node?: SnapshotNode };

// `find … list` (#1625): every match on its own line with a pinned, paste-ready
// ref (ADR 0014) — the whole point of list is that ANY listed ref can drive the
// next command, so no line may render a bare `@eN` the daemon would reject.
// Role/label display goes through the snapshot-line normalizers so a list line
// reads exactly like the snapshot line for the same node on every platform.
function formatFindMatchLines(matches: unknown[], refsGeneration: unknown): string {
  const heading = `${matches.length} match${matches.length === 1 ? '' : 'es'}:`;
  const lines = matches.map((entry) => formatFindMatchLine(entry as FindMatchView, refsGeneration));
  return [heading, ...lines].join('\n');
}

/** What a listed match prints where a paste-ready ref normally goes. */
const FIND_NO_REF_ADDRESS = '(no ref)';

function formatFindMatchLine(view: FindMatchView, refsGeneration: unknown): string {
  const ref =
    view.ref === undefined
      ? FIND_NO_REF_ADDRESS
      : (pinnedRefText(view.ref, refsGeneration) ?? view.ref);
  const role = view.node ? snapshotNodeKind(view.node) : 'element';
  const label = view.node ? displayLabel(view.node, role) : '';
  return `= ${ref} [${role}]${label ? ` "${label}"` : ''}`;
}

function isCliOutput(result: CommandRequestResult): CliOutput {
  const data = result as Record<string, unknown>;
  return { data, text: `Passed: is ${data.predicate ?? 'assertion'}` };
}

function tapCliOutput(result: CommandRequestResult): CliOutput {
  const data = result as Record<string, unknown>;
  const ref = data.ref ?? '';
  const x = data.x;
  const y = data.y;
  if (!ref || typeof x !== 'number' || typeof y !== 'number') {
    return messageCliOutput(data);
  }
  return { data, text: `Tapped @${ref} (${x}, ${y})` };
}

// The settle wrapper is trait-derived (#1652): the settle-capable entries come back with their
// settled diff appended and the rest of the map untouched. Response warnings are nobody's business
// here — `formatCliOutput` appends them once, routed by each command's descriptor (#2682).
export const interactionCliOutputFormatters = withSettleCapableNotes({
  click: resultOutput(tapCliOutput),
  press: resultOutput(tapCliOutput),
  fill: messageOutput,
  longpress: messageOutput,
  hover: messageOutput,
  scroll: messageOutput,
  swipe: messageOutput,
  voiceover: resultOutput(voiceOverCliOutput),
  gesture: messageOutput,
  get: ({ input, result }) =>
    getCliOutput({
      result: result as CommandRequestResult,
      format: input.format === 'attrs' ? 'attrs' : 'text',
    }),
  is: resultOutput(isCliOutput),
  find: resultOutput(findCliOutput),
} satisfies Partial<Record<CommandName, CliOutputFormatter>>);
