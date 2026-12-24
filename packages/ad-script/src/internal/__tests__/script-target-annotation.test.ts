import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseReplayScriptDetailed } from '../script.ts';
import { formatPortableActionLine, formatTargetAnnotationLines } from '../script-formatting.ts';
import type { TargetAnnotationV1 } from '@agent-device/contracts/replay';
import type { SessionAction } from '@agent-device/contracts/session';

function formatReplayScriptForTest(actions: SessionAction[]): string {
  const lines: string[] = [];
  for (const action of actions) {
    lines.push(...formatTargetAnnotationLines(action));
    lines.push(formatPortableActionLine(action, { runtimeIncludeAllPositionals: true }));
  }
  return `${lines.join('\n')}\n`;
}

const SAVE_EVIDENCE: TargetAnnotationV1 = {
  id: 'save',
  role: 'button',
  label: 'Save',
  ancestry: [{ role: 'toolbar', label: 'Editor' }, { role: 'window' }],
  sibling: 0,
  viewportOrder: 0,
  scrollRegion: { role: 'scrollview', id: 'editor-scroll' },
  verification: 'verified',
};

test('a recorded click retains a Unicode line separator in its target ID', () => {
  const targetEvidence = { ...SAVE_EVIDENCE, id: 'save\u2028now' };
  const script = formatReplayScriptForTest([
    { ts: 0, command: 'click', positionals: ['@e12'], flags: {}, targetEvidence },
  ]);
  const { actions, actionLines } = parseReplayScriptDetailed(script);
  assert.deepEqual(actions[0]?.targetEvidence, targetEvidence);
  assert.deepEqual(actionLines, [2]);
});

test('a recorded drag retains both targets when an ID contains a paragraph separator', () => {
  const targetEvidences = {
    source: SAVE_EVIDENCE,
    destination: { ...SAVE_EVIDENCE, id: 'save\u2029later' },
  };
  const script = formatReplayScriptForTest([
    {
      ts: 0,
      command: 'gesture',
      positionals: ['drag', '@e1', '@e2', '800', '500', '0'],
      flags: {},
      targetEvidences,
    },
  ]);
  const { actions, actionLines } = parseReplayScriptDetailed(script);
  assert.deepEqual(actions[0]?.targetEvidences, targetEvidences);
  assert.deepEqual(actionLines, [2]);
});
